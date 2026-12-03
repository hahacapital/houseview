import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { IsoDate } from "@houseview/protocol";
import { expect, test } from "vitest";
import { MockSnapTradeClient } from "../src/connectors/mock-snaptrade/client.js";
import {
	generate,
	mockId,
	type ScenarioState,
} from "../src/connectors/mock-snaptrade/generator.js";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import { reconcile, runDailyReconcile } from "../src/ledger/reconcile.js";
import { syncBrokerage } from "../src/ledger/sync.js";
import { Ledger } from "../src/store/ledger.js";
import { addDays, atEt } from "../src/time.js";
import { DictPrices } from "./support/dict-prices.js";

const BASE = loadScript(scenarioPath("baseline"));
const SYMS = [
	"VTI",
	"VXUS",
	"BND",
	"JNJ",
	"PG",
	"KO",
	"XOM",
	"JPM",
	"HD",
	"BTC",
	"ETH",
];
const END: IsoDate = "2026-08-31";

function makePrices(splits: Record<string, Record<string, string>> = {}) {
	const closes: Record<string, Record<string, string>> = {};
	let i = 0;
	for (let d = BASE.startDate; d <= END; d = addDays(d, 1), i++) {
		const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
		for (const [k, s] of SYMS.entries()) {
			const crypto = s === "BTC" || s === "ETH";
			if (!crypto && (wd === 0 || wd === 6)) continue;
			const base = s === "BTC" ? 90000 : s === "ETH" ? 3000 : 50 + k * 20;
			closes[s] ??= {};
			(closes[s] as Record<string, string>)[d] = String(
				base + ((i * 7 + k * 3) % 11),
			);
		}
	}
	return new DictPrices(closes, {}, splits);
}

/** Daily 07:00 ET syncs for each day in [from, to]; snapshots land on from-1 .. to-1. */
async function build(
	state: ScenarioState,
	prices: DictPrices,
	from: IsoDate,
	to: IsoDate,
) {
	const home = mkdtempSync(join(tmpdir(), "hv-rec-"));
	const ledger = new Ledger(home);
	for (let d = from; d <= to; d = addDays(d, 1)) {
		const now = atEt(d, "07:00");
		await syncBrokerage(
			new MockSnapTradeClient(state, prices, () => now),
			ledger,
			now,
		);
	}
	return { home, ledger };
}

function hashTree(root: string, opts: { exclude?: string[] } = {}): string {
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (!opts.exclude?.includes(e.name)) files.push(relative(root, p));
		}
	};
	walk(root);
	const h = createHash("sha256");
	for (const f of files.sort()) {
		h.update(f);
		h.update(readFileSync(join(root, f)));
	}
	return h.digest("hex");
}

const prices = makePrices();
const state = generate(BASE, prices, END);
const ibkr = mockId(BASE, "ibkr", "account");
const coinbase = mockId(BASE, "coinbase", "account");
const summary = (r: ReturnType<typeof reconcile>) =>
	r.issues.map((i) => [i.kind, i.symbol, i.delta?.toString()]);

test("mismatch fault detected, then reverses when it clears", async () => {
	const { ledger: L } = await build(state, prices, "2026-03-08", "2026-03-24");
	expect(summary(reconcile(L, "2026-03-10"))).toEqual([
		["unit_mismatch", "KO", "-5"],
	]);
	expect(reconcile(L, "2026-03-15").issues).toEqual([]);
	expect(
		reconcile(L, "2026-03-21").issues.map((i) => i.delta?.toString()),
	).toEqual(["5"]);
	expect(reconcile(L, "2026-03-22").issues).toEqual([]);
	const r = reconcile(L, "2026-03-10");
	expect(r.baseline).toBe("2026-03-09");
	expect(r.issues[0]?.accountId).toBe(ibkr);
});

test("clean window has no issues", async () => {
	const { ledger: L } = await build(state, prices, "2026-02-01", "2026-02-12");
	for (let d = "2026-02-02"; d <= "2026-02-10"; d = addDays(d, 1)) {
		expect(reconcile(L, d).issues).toEqual([]);
	}
});

const SPLIT_DAY: IsoDate = "2026-04-10";

test("split with activity is clean; without activity is hinted", async () => {
	const sp = makePrices({ JNJ: { [SPLIT_DAY]: "2" } });
	const st = generate(BASE, sp, END);
	expect(st.events.some((e) => e.type === "SPLIT" && e.symbol === "JNJ")).toBe(
		true,
	);
	const { home, ledger: L } = await build(st, sp, "2026-04-08", "2026-04-13");
	expect(reconcile(L, SPLIT_DAY, sp).issues).toEqual([]);

	const f = join(home, "ledger", "transactions.jsonl");
	const kept = readFileSync(f, "utf8")
		.split("\n")
		.filter((l) => l !== "" && JSON.parse(l).type !== "SPLIT");
	writeFileSync(f, `${kept.join("\n")}\n`);
	const r = reconcile(new Ledger(home), SPLIT_DAY, sp);
	expect(r.issues.length).toBeGreaterThan(0);
	expect(
		r.issues.every((i) => i.kind === "unit_mismatch" && i.symbol === "JNJ"),
	).toBe(true);
	expect(r.issues.every((i) => i.hint === "split_without_activity")).toBe(true);
	expect(reconcile(new Ledger(home), SPLIT_DAY).issues[0]?.hint).toBeNull();
});

test("disabled reports connection only", async () => {
	const { ledger: L } = await build(state, prices, "2026-07-13", "2026-07-16");
	const r = reconcile(L, "2026-07-15");
	const cb = r.issues.filter((i) => i.accountId === coinbase);
	expect(cb.map((i) => i.kind)).toEqual(["connection_disabled"]);
	expect(
		r.issues
			.filter((i) => i.accountId !== coinbase)
			.every((i) => i.kind === "missing_cost_basis"),
	).toBe(true);
});

test("missing cost basis reported", async () => {
	const { ledger: L } = await build(state, prices, "2026-05-02", "2026-05-06");
	const r = reconcile(L, "2026-05-04");
	const m = r.issues.filter((i) => i.kind === "missing_cost_basis");
	expect(m.map((i) => i.symbol)).toEqual(["HD"]);
	expect(r.issues.every((i) => i.kind === "missing_cost_basis")).toBe(true);
});

test("no baseline reported per account", async () => {
	const { ledger: L } = await build(state, prices, "2026-02-01", "2026-02-01");
	const r = reconcile(L, "2026-01-31");
	expect(r.baseline).toBeNull();
	expect(r.issues.map((i) => i.kind)).toEqual([
		"no_baseline",
		"no_baseline",
		"no_baseline",
	]);
	expect(r.issues[0]?.delta).toBeNull();
});

test("runDailyReconcile appends and returns null without snapshots", async () => {
	const { ledger: L } = await build(state, prices, "2026-03-08", "2026-03-24");
	const r = runDailyReconcile(L, atEt("2026-03-25", "07:00"));
	expect(r?.target).toBe("2026-03-23");
	expect(L.readReconcile()).toEqual([r]);
	const empty = new Ledger(mkdtempSync(join(tmpdir(), "hv-rec-")));
	expect(runDailyReconcile(empty, atEt("2026-03-25", "07:00"))).toBeNull();
});

test("reconcile never modifies ledger", async () => {
	const { home, ledger: L } = await build(
		state,
		prices,
		"2026-03-08",
		"2026-03-24",
	);
	const before = hashTree(join(home, "ledger"), {
		exclude: ["reconcile.jsonl"],
	});
	runDailyReconcile(L, atEt("2026-03-25", "07:00"));
	reconcile(L, "2026-03-10");
	expect(hashTree(join(home, "ledger"), { exclude: ["reconcile.jsonl"] })).toBe(
		before,
	);
});

test("outage trades reconcile cleanly once a disabled connection recovers", async () => {
	// coinbase trades almost every day, so the 07-14..07-18 outage has trades
	const busy = {
		...BASE,
		accounts: BASE.accounts.map((a) =>
			a.key === "coinbase" ? { ...a, tradeProb: 0.9 } : a,
		),
	};
	const st = generate(busy, prices, END);
	const outage = st.events.filter(
		(e) =>
			e.accountKey === "coinbase" &&
			(e.type === "BUY" || e.type === "SELL") &&
			e.tradeDate >= "2026-07-14" &&
			e.tradeDate <= "2026-07-18",
	);
	expect(outage.length).toBeGreaterThan(0);
	const { ledger: L } = await build(st, prices, "2026-07-12", "2026-07-23");
	const cb = (target: IsoDate) =>
		reconcile(L, target).issues.filter((i) => i.accountId === coinbase);
	// reconciled after recovery: the verdict comes from the snapshots, not today's accounts.json
	for (let d = "2026-07-14"; d <= "2026-07-18"; d = addDays(d, 1)) {
		expect(cb(d).map((i) => i.kind)).toEqual(["connection_disabled"]);
	}
	expect(cb("2026-07-13")).toEqual([]);
	expect(cb("2026-07-19")).toEqual([]); // first day after recovery
	expect(cb("2026-07-20")).toEqual([]);
	expect(cb("2026-07-21")).toEqual([]);
	const ids = new Set(
		L.transactions({ accountId: coinbase }).map((t) => t.transactionId),
	);
	for (const e of outage) expect(ids.has(e.transactionId)).toBe(true);
});

test("an account missing from the baseline snapshot reports no_baseline", async () => {
	const { ledger: L } = await build(state, prices, "2026-02-03", "2026-02-04");
	const base = L.readSnapshot("2026-02-02") ?? [];
	L.writeSnapshot(
		"2026-02-02",
		base.filter((s) => s.accountId !== coinbase),
		"2026-02-04T00:00:00Z",
	);
	const r = reconcile(L, "2026-02-03");
	expect(r.issues.map((i) => [i.kind, i.accountId])).toEqual([
		["no_baseline", coinbase],
	]);
});
