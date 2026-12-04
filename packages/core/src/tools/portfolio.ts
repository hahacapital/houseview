import {
	decimalString,
	makeRef,
	type Num,
	type Position,
	type PositionSnapshot,
	type RefParts,
	type UtcString,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { addDays, atEt, etDate, isoUtc, parseUtc } from "../time.js";
import { clampAsOf, ToolArgError, type ToolContext } from "./context.js";

type PfField = Extract<RefParts, { kind: "pf" }>["field"];

export interface AccountView {
	id: string;
	name: string;
	institution: string;
	/** null when the account has no snapshot at or before asOf. */
	stateDate: string | null;
	snapshotAsOf: string | null;
	stale: boolean;
	staleReason:
		| "disabled"
		| "old_snapshot"
		| "behind_others"
		| "no_snapshot"
		| null;
	/** null when the account has no snapshot at or before asOf. */
	cash: Num | null;
}

export interface HoldingView {
	symbol: string;
	kind: string;
	currency: string;
	units: Num;
	marketValue: Num;
	costValue: Num;
	unrealizedPnl: Num;
	weight: Num;
	byAccount: { accountId: string; units: Num; price: Num; costBasis: Num }[];
}

export interface PortfolioView {
	asOf: UtcString;
	accounts: AccountView[];
	holdings: HoldingView[];
	cash: Num;
	totalValue: Num;
	unpriced: string[];
	nonUsd: string[];
}

const str = (d: Decimal | null): string | null =>
	d === null ? null : decimalString(d);

/** One account's position in a symbol, with where it was read from. */
interface Held {
	pos: Position;
	stateDate: string;
	ver: UtcString;
}

/** An account's snapshot and the version (syncedAt) of the day's file it came from. */
interface Picked {
	snap: PositionSnapshot;
	ver: UtcString;
}

/**
 * Latest snapshot per account with stateDate <= etDate(asOf) and snapshot.asOf
 * <= asOf (no lookahead). Each day contributes only its newest version synced
 * at or before asOf, so a later same-day sync never changes the answer for an
 * asOf that has already passed.
 */
function pickSnapshots(ctx: ToolContext, asOf: UtcString): Map<string, Picked> {
	const cutoff = etDate(parseUtc(asOf));
	const dates = ctx.ledger
		.snapshotDates()
		.filter((d) => d <= cutoff)
		.reverse();
	const picked = new Map<string, Picked>();
	const known = new Set(ctx.ledger.readAccounts().accounts.map((x) => x.id));
	for (const d of dates) {
		if ([...known].every((id) => picked.has(id))) break;
		const ver = ctx.ledger
			.snapshotVersions(d)
			.filter((v) => v <= asOf)
			.at(-1);
		if (ver === undefined) continue;
		for (const snap of ctx.ledger.readSnapshot(d, { version: ver }) ?? []) {
			if (!picked.has(snap.accountId) && snap.asOf <= asOf)
				picked.set(snap.accountId, { snap, ver });
		}
	}
	return picked;
}

export function portfolioGet(
	ctx: ToolContext,
	a: { as_of?: UtcString },
): PortfolioView {
	return portfolioAt(ctx, clampAsOf(ctx, a.as_of));
}

/** The portfolio as visible at `asOf`, which the caller has already clamped. */
export function portfolioAt(ctx: ToolContext, asOf: UtcString): PortfolioView {
	const { accounts, authorizations } = ctx.ledger.readAccounts();
	const picked = pickSnapshots(ctx, asOf);
	const usable = accounts.filter((x) => picked.has(x.id));
	const pf = (symbol: string | null, field: PfField): string =>
		makeRef({ kind: "pf", asOf, symbol, field });

	const accountViews: AccountView[] = [];
	let cash = new Decimal(0);
	// Frozen snapshots keep advancing their file date, so they must not set the "latest" bar.
	const latest = usable.reduce((m, x) => {
		const snap = (picked.get(x.id) as Picked).snap;
		const frozen =
			parseUtc(snap.asOf) < atEt(snap.stateDate, "16:00").minus({ days: 1 });
		return frozen || snap.stateDate <= m ? m : snap.stateDate;
	}, "");
	for (const acct of accounts) {
		const p = picked.get(acct.id);
		if (p === undefined) {
			// Known account with nothing visible yet: say so instead of dropping it.
			accountViews.push({
				id: acct.id,
				name: acct.name,
				institution: acct.institution,
				stateDate: null,
				snapshotAsOf: null,
				stale: true,
				staleReason: "no_snapshot",
				cash: null,
			});
			continue;
		}
		const { snap, ver } = p;
		const auth = authorizations.find((x) => x.id === acct.authorizationId);
		const close = atEt(snap.stateDate, "16:00");
		// A dead connection shows up historically as a frozen asOf.
		const frozen = parseUtc(snap.asOf) < close.minus({ days: 1 });
		let staleReason: AccountView["staleReason"] = null;
		if (auth?.disabled) staleReason = "disabled";
		else if (frozen) staleReason = "old_snapshot";
		else if (snap.stateDate < latest) staleReason = "behind_others";
		if (snap.cash !== null) cash = cash.plus(snap.cash);
		accountViews.push({
			id: acct.id,
			name: acct.name,
			institution: acct.institution,
			stateDate: snap.stateDate,
			snapshotAsOf: snap.asOf,
			stale: staleReason !== null,
			staleReason,
			cash: {
				value: str(snap.cash),
				ref: makeRef({
					kind: "cash",
					accountId: acct.id,
					stateDate: snap.stateDate,
					ver,
				}),
			},
		});
	}

	const bySymbol = new Map<string, Held[]>();
	const nonUsd = new Set<string>();
	for (const acct of usable) {
		const { snap, ver } = picked.get(acct.id) as Picked;
		for (const p of snap.positions) {
			if (p.currency !== "USD") {
				nonUsd.add(p.symbol);
				continue;
			}
			const list = bySymbol.get(p.symbol) ?? [];
			list.push({ pos: p, stateDate: snap.stateDate, ver });
			bySymbol.set(p.symbol, list);
		}
	}

	interface Merged {
		symbol: string;
		kind: string;
		currency: string;
		units: Decimal;
		mv: Decimal | null;
		cv: Decimal | null;
		by: Held[];
	}
	const merged: Merged[] = [...bySymbol.keys()].sort().map((symbol) => {
		const by = bySymbol.get(symbol) as Held[];
		let units = new Decimal(0);
		let mv: Decimal | null = new Decimal(0);
		let cv: Decimal | null = new Decimal(0);
		for (const { pos } of by) {
			units = units.plus(pos.units);
			mv =
				mv === null || pos.price === null
					? null
					: mv.plus(pos.units.times(pos.price));
			cv =
				cv === null || pos.costBasis === null
					? null
					: cv.plus(pos.units.times(pos.costBasis));
		}
		const first = (by[0] as { pos: Position }).pos;
		return {
			symbol,
			kind: first.kind,
			currency: first.currency,
			units,
			mv,
			cv,
			by,
		};
	});

	const unpriced = merged.filter((m) => m.mv === null).map((m) => m.symbol);
	const total = merged.reduce(
		(s, m) => (m.mv === null ? s : s.plus(m.mv)),
		cash,
	);

	const holdings: HoldingView[] = merged.map((m) => {
		const pnl = m.mv === null || m.cv === null ? null : m.mv.minus(m.cv);
		const weight =
			m.mv === null || total.isZero()
				? null
				: m.mv.div(total).toDecimalPlaces(6);
		return {
			symbol: m.symbol,
			kind: m.kind,
			currency: m.currency,
			units: { value: decimalString(m.units), ref: pf(m.symbol, "units") },
			marketValue: { value: str(m.mv), ref: pf(m.symbol, "marketValue") },
			costValue: { value: str(m.cv), ref: pf(m.symbol, "costValue") },
			unrealizedPnl: { value: str(pnl), ref: pf(m.symbol, "unrealizedPnl") },
			weight: { value: str(weight), ref: pf(m.symbol, "weight") },
			byAccount: m.by.map(({ pos, stateDate, ver }) => {
				const r = (field: "units" | "price" | "costBasis") =>
					makeRef({
						kind: "pos",
						accountId: pos.accountId,
						stateDate,
						ver,
						symbol: pos.symbol,
						field,
					});
				return {
					accountId: pos.accountId,
					units: { value: decimalString(pos.units), ref: r("units") },
					price: { value: str(pos.price), ref: r("price") },
					costBasis: { value: str(pos.costBasis), ref: r("costBasis") },
				};
			}),
		};
	});

	return {
		asOf,
		accounts: accountViews,
		holdings,
		cash: { value: decimalString(cash), ref: pf(null, "cash") },
		totalValue: { value: decimalString(total), ref: pf(null, "totalValue") },
		unpriced,
		nonUsd: [...nonUsd].sort(),
	};
}

export interface TxnView {
	accountId: string;
	transactionId: string;
	type: string;
	tradeDate: string;
	symbol: string | null;
	units: Num;
	price: Num;
	amount: Num;
	fee: Num;
	currency: string;
	description: string;
}

function txnViews(
	ctx: ToolContext,
	f: {
		account_id?: string;
		symbol?: string;
		type?: string;
		start?: string;
		end?: string;
	},
): TxnView[] {
	return ctx.ledger
		.transactions({
			...(f.account_id === undefined ? {} : { accountId: f.account_id }),
			...(f.start === undefined ? {} : { start: f.start }),
			...(f.end === undefined ? {} : { end: f.end }),
		})
		.filter(
			(t) =>
				(f.symbol === undefined || t.symbol === f.symbol) &&
				(f.type === undefined || t.type === f.type),
		)
		.sort(
			(x, y) =>
				(x.tradeDate < y.tradeDate ? -1 : x.tradeDate > y.tradeDate ? 1 : 0) ||
				(x.transactionId < y.transactionId
					? -1
					: x.transactionId > y.transactionId
						? 1
						: 0),
		)
		.map((t) => {
			const n = (
				field: "units" | "price" | "amount" | "fee",
				v: Decimal | null,
			): Num => ({
				value: str(v),
				ref: makeRef({
					kind: "txn",
					accountId: t.accountId,
					transactionId: t.transactionId,
					field,
				}),
			});
			return {
				accountId: t.accountId,
				transactionId: t.transactionId,
				type: t.type,
				tradeDate: t.tradeDate,
				symbol: t.symbol,
				units: n("units", t.units),
				price: n("price", t.price),
				amount: n("amount", t.amount),
				fee: n("fee", t.fee),
				currency: t.currency,
				description: t.description,
			};
		});
}

export function transactionsQuery(
	ctx: ToolContext,
	a: {
		account_id?: string;
		symbol?: string;
		type?: string;
		start?: string;
		end?: string;
		limit?: number;
	},
): { transactions: TxnView[]; truncated: boolean } {
	const limit = a.limit ?? 200;
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
		throw new ToolArgError("limit must be an integer between 1 and 1000");
	const all = txnViews(ctx, a);
	return { transactions: all.slice(0, limit), truncated: all.length > limit };
}

export interface ChangeView {
	symbol: string;
	unitsDelta: Num;
	valueDelta: Num;
}

export function portfolioChanges(
	ctx: ToolContext,
	a: { from: string; to: string },
): {
	from: string;
	to: string;
	changes: ChangeView[];
	transactions: TxnView[];
} {
	if (a.from > a.to) throw new ToolArgError("from must not be after to");
	const at = (d: string) => clampAsOf(ctx, isoUtc(atEt(d, "23:59:59")));
	return {
		from: a.from,
		to: a.to,
		changes: changesAt(ctx, {
			from: a.from,
			fromAsOf: at(a.from),
			to: a.to,
			toAsOf: at(a.to),
		}),
		transactions: txnViews(ctx, { start: addDays(a.from, 1), end: a.to }),
	};
}

/**
 * Per-symbol deltas between the portfolios at two already-clamped instants.
 * The chg refs pin both instants, so resolving one later reads exactly these
 * two portfolios instead of re-clamping "end of day" to a later now.
 */
export function changesAt(
	ctx: ToolContext,
	k: { from: string; fromAsOf: UtcString; to: string; toAsOf: UtcString },
): ChangeView[] {
	const before = portfolioAt(ctx, k.fromAsOf);
	const after = portfolioAt(ctx, k.toAsOf);
	const zero = new Decimal(0);
	const find = (v: PortfolioView, s: string) =>
		v.holdings.find((h) => h.symbol === s);
	const symbols = [
		...new Set([
			...before.holdings.map((h) => h.symbol),
			...after.holdings.map((h) => h.symbol),
		]),
	].sort();
	return symbols.map((symbol): ChangeView => {
		const b = find(before, symbol);
		const e = find(after, symbol);
		const u0 = new Decimal(b?.units.value ?? 0);
		const u1 = new Decimal(e?.units.value ?? 0);
		const side = (h: HoldingView | undefined): Decimal | null =>
			h === undefined
				? zero
				: h.marketValue.value === null
					? null
					: new Decimal(h.marketValue.value);
		const v0 = side(b);
		const v1 = side(e);
		const ref = (field: "unitsDelta" | "valueDelta") =>
			makeRef({ kind: "chg", ...k, symbol, field });
		return {
			symbol,
			unitsDelta: {
				value: decimalString(u1.minus(u0)),
				ref: ref("unitsDelta"),
			},
			valueDelta: {
				value: v0 === null || v1 === null ? null : decimalString(v1.minus(v0)),
				ref: ref("valueDelta"),
			},
		};
	});
}

export interface IssueView {
	kind: string;
	accountId: string;
	symbol: string | null;
	hint: string | null;
	expected: Num;
	actual: Num;
	delta: Num;
}

export function reconcileStatus(ctx: ToolContext): {
	target: string | null;
	baseline?: string | null;
	checkedAt?: string;
	issues: IssueView[];
} {
	const all = ctx.ledger.readReconcile();
	const index = all.length - 1;
	const last = all[index];
	if (last === undefined) return { target: null, issues: [] };
	return {
		target: last.target,
		baseline: last.baseline,
		checkedAt: last.checkedAt,
		issues: last.issues.map((i, k) => {
			const n = (
				field: "expected" | "actual" | "delta",
				v: Decimal | null,
			): Num => ({
				value: str(v),
				ref: makeRef({
					kind: "rec",
					checkedAt: last.checkedAt,
					index,
					issue: k,
					field,
				}),
			});
			return {
				kind: i.kind,
				accountId: i.accountId,
				symbol: i.symbol,
				hint: i.hint,
				expected: n("expected", i.expected),
				actual: n("actual", i.actual),
				delta: n("delta", i.delta),
			};
		}),
	};
}
