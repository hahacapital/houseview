import type {
	IsoDate,
	Issue,
	PositionSnapshot,
	ReconcileResult,
	Transaction,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { DateTime } from "luxon";
import { unitEffect } from "../connectors/brokerage/normalize.js";
import type { PriceSource } from "../connectors/mock-snaptrade/prices.js";
import type { Ledger } from "../store/ledger.js";
import { addDays, etDate, isoUtc, parseUtc, stateDate } from "../time.js";

const TOLERANCE = new Decimal("1e-8");

function issue(i: Partial<Issue> & Pick<Issue, "kind" | "accountId">): Issue {
	return {
		symbol: null,
		expected: null,
		actual: null,
		delta: null,
		hint: null,
		...i,
	};
}

/** Date whose closing state a snapshot reflects (earlier than its file date when the data is frozen). */
const effectiveDate = (snap: PositionSnapshot): IsoDate =>
	stateDate(parseUtc(snap.asOf));

function unitsOf(snap: PositionSnapshot | undefined): Map<string, Decimal> {
	const m = new Map<string, Decimal>();
	for (const p of snap?.positions ?? []) {
		if (p.kind === "cash") continue;
		m.set(p.symbol, (m.get(p.symbol) ?? new Decimal(0)).plus(p.units));
	}
	return m;
}

/**
 * Read-only: compares snapshot(target) with the latest earlier snapshot plus
 * the transactions in between. Uses only the ledger's snapshots and
 * transactions, never the current accounts.json.
 *
 * Per account, a snapshot's effective date is stateDate(asOf). A target
 * snapshot whose data predates `target` (frozen while the connection is
 * disabled) is reported as connection_disabled without a unit comparison.
 * Otherwise expected units = baseline units + unitEffect of the trades dated
 * in (baseline effective date, target], so trades made while the baseline
 * was frozen are counted once the connection recovers.
 */
export function reconcile(
	ledger: Ledger,
	target: IsoDate,
	splits?: PriceSource,
	now?: DateTime,
): ReconcileResult {
	const checkedAt = isoUtc(now ?? DateTime.utc());
	const targetSnaps = ledger.readSnapshot(target);
	if (targetSnaps === null) throw new Error(`no snapshot for ${target}`);
	const baseline =
		ledger
			.snapshotDates()
			.filter((d) => d < target)
			.at(-1) ?? null;
	const baseSnaps =
		baseline === null ? [] : (ledger.readSnapshot(baseline) ?? []);

	const issues: Issue[] = [];
	for (const snap of targetSnaps) {
		const accountId = snap.accountId;
		if (effectiveDate(snap) < target) {
			issues.push(issue({ kind: "connection_disabled", accountId }));
			continue;
		}
		for (const p of snap.positions) {
			if (p.kind !== "cash" && p.costBasis === null && p.units.gt(0)) {
				issues.push(
					issue({ kind: "missing_cost_basis", accountId, symbol: p.symbol }),
				);
			}
		}
		const base = baseSnaps.find((x) => x.accountId === accountId);
		if (base === undefined) {
			issues.push(issue({ kind: "no_baseline", accountId }));
			continue;
		}

		const from = effectiveDate(base);
		const before = unitsOf(base);
		const after = unitsOf(snap);
		const txns: Transaction[] = ledger
			.transactions({ accountId, start: addDays(from, 1), end: target })
			.filter((t) => t.symbol !== null);
		const symbols = new Set<string>([...before.keys(), ...after.keys()]);
		for (const t of txns) if (t.symbol !== null) symbols.add(t.symbol);

		for (const symbol of [...symbols].sort()) {
			let expected = before.get(symbol) ?? new Decimal(0);
			for (const t of txns)
				if (t.symbol === symbol) expected = expected.plus(unitEffect(t));
			const actual = after.get(symbol) ?? new Decimal(0);
			const delta = actual.minus(expected);
			if (delta.abs().lte(TOLERANCE)) continue;
			issues.push(
				issue({
					kind: "unit_mismatch",
					accountId,
					symbol,
					expected,
					actual,
					delta,
					hint: splitHint(splits, symbol, from, target, txns)
						? "split_without_activity"
						: null,
				}),
			);
		}
	}
	return { target, baseline, issues, checkedAt };
}

function splitHint(
	splits: PriceSource | undefined,
	symbol: string,
	baseline: IsoDate,
	target: IsoDate,
	txns: Transaction[],
): boolean {
	if (!splits) return false;
	if (txns.some((t) => t.symbol === symbol && t.type === "SPLIT")) return false;
	for (let d = addDays(baseline, 1); d <= target; d = addDays(d, 1)) {
		if (splits.splitRatio(symbol, d) !== null) return true;
	}
	return false;
}

/** Reconciles the latest snapshot dated <= etDate(now) - 1 day and appends the result to reconcile.jsonl. */
export function runDailyReconcile(
	ledger: Ledger,
	now: DateTime,
	splits?: PriceSource,
): ReconcileResult | null {
	const limit = addDays(etDate(now), -1);
	const target = ledger
		.snapshotDates()
		.filter((d) => d <= limit)
		.at(-1);
	if (target === undefined) return null;
	const result = reconcile(ledger, target, splits, now);
	ledger.appendReconcile(result);
	return result;
}
