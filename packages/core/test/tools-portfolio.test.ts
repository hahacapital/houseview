import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Num } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { beforeAll, describe, expect, test } from "vitest";
import type { EventStore } from "../src/store/events.js";
import type { Ledger } from "../src/store/ledger.js";
import { atEt, etDate, isoUtc } from "../src/time.js";
import type { ToolContext } from "../src/tools/context.js";
import {
	portfolioChanges,
	portfolioGet,
	reconcileStatus,
	transactionsQuery,
} from "../src/tools/portfolio.js";
import { RefNotFound, resolveRef } from "../src/tools/refs.js";
import { buildLedgerHome } from "./support/ledger-home.js";

let home: string;
let ledger: Ledger;
let ctx: ToolContext;
const AS_OF = "2026-07-16T15:00:00Z";

beforeAll(async () => {
	({ home, ledger } = await buildLedgerHome([
		["2026-03-02", "2026-03-13"],
		["2026-07-10", "2026-07-20"],
	]));
	ctx = {
		ledger,
		series: undefined as never,
		events: undefined as unknown as EventStore,
		clock: () => atEt("2026-07-20", "12:00"),
		dataengine: undefined as never,
		home: "",
	};
}, 120000);

/** Rewrites the snapshots of every version in a positions/<date>.jsonl text. */
function editSnapshots(
	jsonl: string,
	f: (snaps: { accountId: string }[]) => object[],
): string {
	return jsonl
		.split("\n")
		.filter(Boolean)
		.map((l) => {
			const v = JSON.parse(l) as { snapshots: { accountId: string }[] };
			return `${JSON.stringify({ ...v, snapshots: f(v.snapshots) })}\n`;
		})
		.join("");
}

function collectNums(v: unknown, out: Num[] = []): Num[] {
	if (Array.isArray(v)) for (const x of v) collectNums(x, out);
	else if (v !== null && typeof v === "object") {
		const o = v as Record<string, unknown>;
		if ("ref" in o && "value" in o && typeof o.ref === "string")
			out.push(o as unknown as Num);
		else for (const x of Object.values(o)) collectNums(x, out);
	}
	return out;
}

function expectResolvable(out: unknown) {
	const nums = collectNums(out);
	expect(nums.length).toBeGreaterThan(0);
	for (const n of nums) {
		const r = resolveRef(ctx, n.ref);
		expect(r === null ? null : String(r), n.ref).toBe(
			n.value === null ? null : String(n.value),
		);
	}
}

const coinbaseId = () =>
	ledger.readAccounts().accounts.find((a) => a.institution.includes("Coinbase"))
		?.id as string;

describe("portfolio_get", () => {
	test("Coinbase in the outage is old_snapshot but BTC/ETH remain", () => {
		const v = portfolioGet(ctx, { as_of: AS_OF });
		const cb = v.accounts.find((a) => a.id === coinbaseId());
		expect(cb?.stale).toBe(true);
		expect(cb?.staleReason).toBe("old_snapshot");
		const syms = v.holdings.map((h) => h.symbol);
		expect(syms).toContain("BTC");
		expect(syms).toContain("ETH");
	});

	test("no lookahead: live accounts use the 07-15 file at 07-16T15:00Z", () => {
		const file = ledger.readSnapshot("2026-07-16") ?? [];
		const liveFile = file.filter((x) => x.accountId !== coinbaseId());
		expect(liveFile).toHaveLength(2);
		for (const x of liveFile) expect(x.asOf > AS_OF).toBe(true);
		const v = portfolioGet(ctx, { as_of: AS_OF });
		const live = v.accounts.filter((a) => a.id !== coinbaseId());
		expect(live).toHaveLength(2);
		for (const a of live) {
			expect(a.stateDate).toBe("2026-07-15");
			expect((a.snapshotAsOf as string) <= AS_OF).toBe(true);
			expect(a.stale).toBe(false);
		}
	});

	test("currently disabled authorization is reported as disabled", () => {
		const orig = ledger.readAccounts();
		try {
			ledger.writeAccounts(
				orig.accounts,
				orig.authorizations.map((a) =>
					a.id ===
					orig.accounts.find((x) => x.id === coinbaseId())?.authorizationId
						? { ...a, disabled: true, disabledDate: "2026-07-14" }
						: a,
				),
			);
			const v = portfolioGet(ctx, { as_of: AS_OF });
			const cb = v.accounts.find((a) => a.id === coinbaseId());
			expect(cb?.stale).toBe(true);
			expect(cb?.staleReason).toBe("disabled");
			expect(v.holdings.map((h) => h.symbol)).toContain("BTC");
		} finally {
			ledger.writeAccounts(orig.accounts, orig.authorizations);
		}
	});

	test("account missing from the newest visible file falls back: behind_others", () => {
		const asOf = "2026-03-12T15:00:00Z";
		const ibkr = ledger
			.readAccounts()
			.accounts.find((a) => a.institution.includes("IBKR"))?.id as string;
		const p = join(home, "ledger", "positions", "2026-03-11.jsonl");
		const orig = readFileSync(p, "utf8");
		try {
			const before = portfolioGet(ctx, { as_of: asOf });
			expect(before.accounts.find((a) => a.id === ibkr)?.stateDate).toBe(
				"2026-03-11",
			);
			writeFileSync(
				p,
				editSnapshots(orig, (snaps) =>
					snaps.filter((s) => s.accountId !== ibkr),
				),
			);
			const v = portfolioGet(ctx, { as_of: asOf });
			const a = v.accounts.find((x) => x.id === ibkr);
			expect(a?.stateDate).toBe("2026-03-10");
			expect(a?.stale).toBe(true);
			expect(a?.staleReason).toBe("behind_others");
			expect(v.holdings.map((h) => h.symbol)).toContain("VTI");
			expect(v.holdings.length).toBe(before.holdings.length);
		} finally {
			writeFileSync(p, orig);
		}
	});

	test("future as_of is clamped to now", () => {
		const now = isoUtc(ctx.clock());
		const v = portfolioGet(ctx, { as_of: "2030-01-01T00:00:00Z" });
		expect(v.asOf).toBe(now);
		expect(v).toEqual(portfolioGet(ctx, {}));
		for (const n of collectNums(v)) expect(n.ref).not.toContain("2030");
		const today = etDate(ctx.clock());
		const far = portfolioChanges(ctx, { from: "2026-07-10", to: "2030-01-01" });
		const near = portfolioChanges(ctx, { from: "2026-07-10", to: today });
		const vals = (x: typeof far) =>
			x.changes.map((c) => [c.symbol, c.unitsDelta.value, c.valueDelta.value]);
		expect(vals(far)).toEqual(vals(near));
	});

	test("account with no snapshot at as_of is listed as no_snapshot", () => {
		const orig = ledger.readAccounts();
		try {
			const first = orig.accounts[0];
			if (!first) throw new Error("no accounts");
			ledger.writeAccounts(
				[
					...orig.accounts,
					{ ...first, id: "acct-new", name: "New", number: "999" },
				],
				orig.authorizations,
			);
			const before = portfolioGet(ctx, { as_of: AS_OF });
			const a = before.accounts.find((x) => x.id === "acct-new");
			expect(a).toMatchObject({
				id: "acct-new",
				name: "New",
				stale: true,
				staleReason: "no_snapshot",
				stateDate: null,
				snapshotAsOf: null,
				cash: null,
			});
			expect(before.accounts).toHaveLength(orig.accounts.length + 1);
			expect(
				before.holdings.flatMap((h) => h.byAccount.map((b) => b.accountId)),
			).not.toContain("acct-new");
			expectResolvable(before);
		} finally {
			ledger.writeAccounts(orig.accounts, orig.authorizations);
		}
	});

	test("VTI merges across IBKR and Robinhood", () => {
		const v = portfolioGet(ctx, { as_of: AS_OF });
		const vti = v.holdings.find((h) => h.symbol === "VTI");
		expect(vti?.byAccount).toHaveLength(2);
		const sum = (vti?.byAccount ?? []).reduce(
			(s, b) => s.plus(String(b.units.value)),
			new Decimal(0),
		);
		expect(new Decimal(String(vti?.units.value)).equals(sum)).toBe(true);
	});

	test("HD has no cost basis from May", () => {
		const v = portfolioGet(ctx, { as_of: AS_OF });
		const hd = v.holdings.find((h) => h.symbol === "HD");
		expect(hd?.costValue.value).toBeNull();
		expect(hd?.unrealizedPnl.value).toBeNull();
		expect(hd?.marketValue.value).not.toBeNull();
	});

	test("weights plus cash weight sum to 1", () => {
		const v = portfolioGet(ctx, { as_of: AS_OF });
		let s = new Decimal(String(v.cash.value)).div(String(v.totalValue.value));
		for (const h of v.holdings) s = s.plus(String(h.weight.value ?? 0));
		expect(s.minus(1).abs().lte("1e-5")).toBe(true);
	});

	test("every ref recomputes", () => {
		expectResolvable(portfolioGet(ctx, { as_of: AS_OF }));
		expectResolvable(portfolioGet(ctx, { as_of: "2026-03-12T15:00:00Z" }));
		expectResolvable(portfolioGet(ctx, {}));
	});
});

describe("other tools", () => {
	test("reconcile_status shows KO unit_mismatch after 03-10", () => {
		const all = ledger.readReconcile();
		expect(
			all.some((r) =>
				r.issues.some((i) => i.kind === "unit_mismatch" && i.symbol === "KO"),
			),
		).toBe(true);
		const r = reconcileStatus(ctx);
		expect(r.target).not.toBeNull();
		expectResolvable(r);
	});

	test("reconcile_status refs recompute for entries with issues", () => {
		// Hide the July entries so the last entry is the one right after KO diverges.
		const marchEnd = ledger
			.readReconcile()
			.findLastIndex(
				(r) =>
					r.target <= "2026-03-13" &&
					r.issues.some((i) => i.kind === "unit_mismatch" && i.symbol === "KO"),
			);
		const view = Object.create(ledger) as Ledger;
		view.readReconcile = () => ledger.readReconcile().slice(0, marchEnd + 1);
		const c = { ...ctx, ledger: view };
		const r = reconcileStatus(c);
		const ko = r.issues.find((i) => i.symbol === "KO");
		expect(ko?.kind).toBe("unit_mismatch");
		expect(r.issues.length).toBeGreaterThan(0);
		for (const n of collectNums(r))
			expect(
				resolveRef(c, n.ref) === null ? null : String(resolveRef(c, n.ref)),
			).toBe(n.value === null ? null : String(n.value));
	});

	test("transactions_query limit truncates", () => {
		const r = transactionsQuery(ctx, { limit: 3 });
		expect(r.transactions).toHaveLength(3);
		expect(r.truncated).toBe(true);
		const dates = r.transactions.map((t) => t.tradeDate);
		expect([...dates].sort()).toEqual(dates);
		expectResolvable(r);
		const all = transactionsQuery(ctx, {});
		expect(all.truncated).toBe(false);
		expectResolvable({ x: all.transactions.slice(0, 40) });
	});

	test("orphan snapshot account does not stop the carry-forward scan", () => {
		const asOf = "2026-03-12T15:00:00Z";
		const ibkr = ledger
			.readAccounts()
			.accounts.find((a) => a.institution.includes("IBKR"))?.id as string;
		const p = join(home, "ledger", "positions", "2026-03-11.jsonl");
		const orig = readFileSync(p, "utf8");
		try {
			writeFileSync(
				p,
				editSnapshots(orig, (snaps) => {
					const template = snaps.find((x) => x.accountId === ibkr) as object;
					return [
						...snaps.filter((x) => x.accountId !== ibkr),
						{ ...template, accountId: "orphan-not-in-accounts-json" },
					];
				}),
			);
			const v = portfolioGet(ctx, { as_of: asOf });
			expect(v.accounts.map((a) => a.id)).not.toContain(
				"orphan-not-in-accounts-json",
			);
			const a = v.accounts.find((x) => x.id === ibkr);
			expect(a?.stateDate).toBe("2026-03-10");
			expect(v.holdings.map((h) => h.symbol)).toContain("VTI");
		} finally {
			writeFileSync(p, orig);
		}
	});

	test("invalid limit and reversed range are rejected", () => {
		for (const limit of [0, 1001, 1.5, Number.NaN])
			expect(() => transactionsQuery(ctx, { limit })).toThrow();
		expect(() =>
			portfolioChanges(ctx, { from: "2026-07-16", to: "2026-07-10" }),
		).toThrow();
	});

	test("portfolio_changes refs recompute", () => {
		const r = portfolioChanges(ctx, { from: "2026-07-10", to: "2026-07-16" });
		expect(r.changes.length).toBeGreaterThan(0);
		expectResolvable(r);
	});

	test("unknown refs throw RefNotFound", () => {
		expect(() => resolveRef(ctx, "pos:nope:2026-07-15:VTI:units")).toThrow(
			RefNotFound,
		);
		expect(() =>
			resolveRef(ctx, "rec:2026-01-01T00%3A00%3A00Z:0:0:delta"),
		).toThrow(RefNotFound);
		expect(() =>
			resolveRef(ctx, "pf:2026-07-16T15%3A00%3A00Z:ZZZZ:units"),
		).toThrow(RefNotFound);
	});
});
