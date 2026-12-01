import type { Decimal } from "decimal.js";
import { expect, test } from "vitest";
import {
	generate,
	uuidv5,
} from "../src/connectors/mock-snaptrade/generator.js";
import {
	loadScript,
	scenarioPath,
	zFault,
} from "../src/connectors/mock-snaptrade/script.js";
import { addDays } from "../src/time.js";
import { DictPrices } from "./support/dict-prices.js";

const BASELINE = scenarioPath("baseline");
const S = loadScript(BASELINE);
const SPLIT = loadScript(scenarioPath("split_2024"));

function isWeekday(d: string): boolean {
	const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
	return wd !== 0 && wd !== 6;
}

/** Weekday closes for equities, every-day closes for BTC/ETH. */
function makePrices(
	start: string,
	end: string,
	extra: {
		divs?: Record<string, Record<string, string>>;
		splits?: Record<string, Record<string, string>>;
	} = {},
): DictPrices {
	const closes: Record<string, Record<string, string>> = {};
	const syms = [
		"VTI",
		"VXUS",
		"BND",
		"JNJ",
		"PG",
		"KO",
		"XOM",
		"JPM",
		"HD",
		"WMT",
		"BTC",
		"ETH",
	];
	let i = 0;
	for (let d = start; d <= end; d = addDays(d, 1), i++) {
		for (const [k, s] of syms.entries()) {
			const crypto = s === "BTC" || s === "ETH";
			if (!crypto && !isWeekday(d)) continue;
			const base = s === "BTC" ? 90000 : s === "ETH" ? 3000 : 50 + k * 20;
			closes[s] ??= {};
			(closes[s] as Record<string, string>)[d] = (
				base +
				((i * 7 + k * 3) % 11)
			).toString();
		}
	}
	return new DictPrices(closes, extra.divs, extra.splits);
}

const D = "2026-03-01";
const P = makePrices(S.startDate, "2026-06-01", {
	divs: { VTI: { "2026-02-10": "0.8" } },
});

test("deterministic", () => {
	expect(generate(S, P, D).events).toEqual(generate(S, P, D).events);
});

test("extending through keeps past", () => {
	const a = generate(S, P, "2026-03-01").events;
	const b = generate(S, P, "2026-04-01").events;
	expect(a.length).toBeGreaterThan(10);
	expect(b.length).toBeGreaterThan(a.length);
	expect(b.slice(0, a.length)).toEqual(a);
});

test("opening state: cash is initialCash, holdings are initial positions", () => {
	const st = generate(S, P, S.startDate);
	const ibkr = S.accounts[0];
	expect(
		st.cash("ibkr", S.startDate).equals(ibkr?.initialCash as Decimal),
	).toBe(true);
	expect(st.holdings("ibkr", S.startDate).get("VTI")?.units.toString()).toBe(
		"30",
	);
	expect(
		st.holdings("ibkr", S.startDate).get("VTI")?.totalCost.toString(),
	).toBe("9000");
});

test("no trades on days without price", () => {
	const st = generate(S, P, "2026-06-01");
	const trades = st.events.filter(
		(e) => (e.type === "BUY" || e.type === "SELL") && e.tradeDate > S.startDate,
	);
	expect(trades.length).toBeGreaterThan(0);
	for (const e of trades) {
		expect(P.rawClose(e.symbol as string, e.tradeDate)).not.toBeNull();
		if (e.accountKey !== "coinbase") expect(isWeekday(e.tradeDate)).toBe(true);
	}
	// equity accounts never act on weekends at all
	for (const e of st.events) {
		if (e.accountKey !== "coinbase" && e.tradeDate > S.startDate) {
			expect(isWeekday(e.tradeDate)).toBe(true);
		}
	}
});

test("monthly contribution lands on first trading day of month", () => {
	const st = generate(S, P, "2026-06-01");
	const days = st.events
		.filter(
			(e) =>
				e.accountKey === "ibkr" &&
				e.type === "CONTRIBUTION" &&
				e.tradeDate > S.startDate,
		)
		.map((e) => e.tradeDate);
	expect(days).toEqual(
		[
			"2026-01-01",
			"2026-02-02",
			"2026-03-02",
			"2026-04-01",
			"2026-05-01",
			"2026-06-01",
		].filter((d) => P.rawClose("VTI", d) !== null),
	);
});

test("dividend pays units x per-share", () => {
	const st = generate(S, P, "2026-02-28");
	const div = st.events.find(
		(e) =>
			e.type === "DIVIDEND" && e.accountKey === "ibkr" && e.symbol === "VTI",
	);
	if (!div) throw new Error("no dividend");
	const units = st.holdings("ibkr", "2026-02-09").get("VTI")?.units as Decimal;
	expect(div.amount.equals(units.times("0.8"))).toBe(true);
});

test("split adds units, keeps cost", () => {
	const BEFORE = "2024-02-23";
	const AFTER = "2024-02-26";
	const quiet = {
		...SPLIT,
		accounts: SPLIT.accounts.map((a) => ({ ...a, tradeProb: 0 })),
	};
	const p = makePrices(SPLIT.startDate, "2024-03-15", {
		splits: { WMT: { [AFTER]: "3" } },
	});
	const st = generate(quiet, p, AFTER);
	const h0 = st.holdings("ibkr", BEFORE).get("WMT") as {
		units: Decimal;
		totalCost: Decimal;
	};
	const h1 = st.holdings("ibkr", AFTER).get("WMT") as {
		units: Decimal;
		totalCost: Decimal;
	};
	expect(h1.units.equals(h0.units.times(3))).toBe(true);
	expect(h1.totalCost.equals(h0.totalCost)).toBe(true);
	// also holds with trading enabled: split event units = held x (ratio-1)
	const st2 = generate(SPLIT, p, AFTER);
	const ev = st2.events.find((e) => e.type === "SPLIT" && e.symbol === "WMT");
	const pre = st2.holdings("ibkr", BEFORE).get("WMT") as { units: Decimal };
	if (!ev) throw new Error("no split event");
	expect(ev.units.equals(pre.units.times(2))).toBe(true);
});

test("fractional quantization", () => {
	const st = generate(S, makePrices(S.startDate, "2026-12-01"), "2026-12-01");
	let seen = { robinhood: 0, coinbase: 0, ibkr: 0 };
	for (const e of st.events) {
		if (e.type !== "BUY" && e.type !== "SELL") continue;
		if (e.tradeDate === S.startDate) continue;
		const maxDp = { robinhood: 4, coinbase: 8, ibkr: 0 }[
			e.accountKey as "ibkr"
		];
		expect(e.units.decimalPlaces()).toBeLessThanOrEqual(maxDp);
		seen = { ...seen, [e.accountKey]: seen[e.accountKey as "ibkr"] + 1 };
	}
	expect(seen.robinhood).toBeGreaterThan(0);
	expect(seen.coinbase).toBeGreaterThan(0);
	expect(seen.ibkr).toBeGreaterThan(0);
});

test("cash and units never negative; fees applied", () => {
	const through = "2026-12-01";
	const st = generate(S, makePrices(S.startDate, through), through);
	for (const a of S.accounts) {
		const book = st.holdings(a.key, S.startDate);
		expect(book.size).toBe(a.initialPositions.length);
		for (let d = S.startDate; d <= through; d = addDays(d, 1)) {
			expect(st.cash(a.key, d).greaterThanOrEqualTo(0)).toBe(true);
			for (const h of st.holdings(a.key, d).values()) {
				expect(h.units.greaterThan(0)).toBe(true);
			}
		}
	}
	const ib = st.events.find(
		(e) =>
			e.accountKey === "ibkr" && e.type === "BUY" && e.tradeDate > S.startDate,
	);
	expect(ib?.fee.toString()).toBe("1");
	const cb = st.events.find(
		(e) =>
			e.accountKey === "coinbase" &&
			e.type === "BUY" &&
			e.tradeDate > S.startDate,
	);
	expect(cb?.fee.equals(cb.amount.abs().times("0.006"))).toBe(true);
});

test("transaction ids are unique and stable uuids", () => {
	const st = generate(S, P, D);
	const ids = st.events.map((e) => e.transactionId);
	expect(new Set(ids).size).toBe(ids.length);
	expect(ids[0]).toMatch(
		/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
	);
});

test("baseline universe is fixed", () => {
	const s = loadScript(BASELINE);
	expect(new Set(s.accounts.flatMap((a) => a.universe))).toEqual(
		new Set([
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
		]),
	);
	expect(s.seed).toBe(20261201);
	expect(s.faults.map((f) => f.kind)).toEqual([
		"position_mismatch",
		"missing_cost_basis",
		"auth_disabled",
	]);
});

test("fault schema requires symbol/delta where needed", () => {
	const base = { account: "ibkr", start: "2026-03-10" };
	const bad = [
		{ ...base, kind: "position_mismatch", symbol: "KO" },
		{ ...base, kind: "position_mismatch", delta: "-5" },
		{ ...base, kind: "missing_cost_basis" },
	];
	for (const f of bad) expect(zFault.safeParse(f).success).toBe(false);
	expect(zFault.safeParse({ ...base, kind: "auth_disabled" }).success).toBe(
		true,
	);
	expect(
		zFault.safeParse({
			...base,
			kind: "position_mismatch",
			symbol: "KO",
			delta: "-5",
		}).success,
	).toBe(true);
});

test("uuidv5 matches the RFC 4122 test vector", () => {
	expect(
		uuidv5("www.example.com", "6ba7b810-9dad-11d1-80b4-00c04fd430c8"),
	).toBe("2ed6657d-e927-568b-95e1-2665a8aea6a2");
});
