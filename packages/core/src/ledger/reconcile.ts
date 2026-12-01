import type {
	IsoDate,
	Issue,
	ReconcileResult,
	Transaction,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { DateTime } from "luxon";
import { unitEffect } from "../connectors/brokerage/normalize.js";
import type { PriceSource } from "../connectors/mock-snaptrade/prices.js";
import type { Ledger } from "../store/ledger.js";
import { addDays, etDate, isoUtc } from "../time.js";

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

/** Read-only: compares snapshot(target) with the latest earlier snapshot plus the transactions in between. */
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

	const { accounts, authorizations } = ledger.readAccounts();
	const disabledAuth = new Set(
		authorizations.filter((a) => a.disabled).map((a) => a.id),
	);
	const disabledAccounts = new Set(
		accounts
			.filter((a) => disabledAuth.has(a.authorizationId))
			.map((a) => a.id),
	);

	const issues: Issue[] = [];
	for (const snap of targetSnaps) {
		const accountId = snap.accountId;
		if (disabledAccounts.has(accountId)) {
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
		if (baseline === null) {
			issues.push(issue({ kind: "no_baseline", accountId }));
			continue;
		}

		const unitsOf = (snaps: typeof targetSnaps): Map<string, Decimal> => {
			const m = new Map<string, Decimal>();
			const s = snaps.find((x) => x.accountId === accountId);
			for (const p of s?.positions ?? []) {
				if (p.kind === "cash") continue;
				m.set(p.symbol, (m.get(p.symbol) ?? new Decimal(0)).plus(p.units));
			}
			return m;
		};
		const before = unitsOf(baseSnaps);
		const after = unitsOf(targetSnaps);
		const txns: Transaction[] = ledger
			.transactions({ accountId, start: addDays(baseline, 1), end: target })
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
					hint: splitHint(splits, symbol, baseline, target, txns)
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
