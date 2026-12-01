import type { IsoDate } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { DateTime } from "luxon";
import { expect, test } from "vitest";
import {
	toTransaction,
	unitEffect,
} from "../src/connectors/brokerage/normalize.js";
import { MockSnapTradeClient } from "../src/connectors/mock-snaptrade/client.js";
import {
	generate,
	mockId,
} from "../src/connectors/mock-snaptrade/generator.js";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import { addDays, atEt } from "../src/time.js";
import { DictPrices } from "./support/dict-prices.js";
import { validate } from "./support/snaptrade-spec.js";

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

function makePrices(
	start: IsoDate,
	end: IsoDate,
	skip: string[] = [],
	splits: Record<string, Record<string, string>> = {},
) {
	const closes: Record<string, Record<string, string>> = {};
	let i = 0;
	for (let d = start; d <= end; d = addDays(d, 1), i++) {
		const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
		for (const [k, s] of SYMS.entries()) {
			if (skip.includes(s)) continue;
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

const D = "2026-03-02"; // Monday
const prices = makePrices(BASE.startDate, "2026-08-31");
const state = generate(BASE, prices, "2026-08-31");
const acc = (key: string) => mockId(BASE, key, "account");
const clientAt = (now: DateTime, p = prices, s = state) =>
	new MockSnapTradeClient(s, p, () => now);
const at = (d: IsoDate) => atEt(d, "17:00");
const ACC = acc("ibkr");

type Txns = {
	data: { transaction_id: string }[];
	pagination: { total: number };
};
const ids = (r: unknown) => (r as Txns).data.map((x) => x.transaction_id);
type Pos = {
	results: {
		instrument: { symbol: string };
		units: string;
		cost_basis: string | null;
		price: string | null;
	}[];
	data_freshness: { as_of: string };
};
const units = (r: unknown, sym: string) =>
	(r as Pos).results.find((p) => p.instrument.symbol === sym)?.units;

test.each(["ibkr", "robinhood", "coinbase"])(
	"responses match pinned spec for %s",
	async (key) => {
		const c = clientAt(at(D));
		const id = acc(key);
		validate("BrokerageAuthorization[]", await c.listAuthorizations());
		validate("Account[]", await c.listAccounts());
		validate("AllAccountPositionsResponse", await c.getPositions(id));
		validate("Balance[]", await c.getBalances(id));
		validate("AccountTransactionsResponse", await c.getTransactions(id));
	},
);

test("transactions appear T+1", async () => {
	const id = state.events.find(
		(e) => e.accountKey === "ibkr" && e.tradeDate > BASE.startDate,
	);
	if (!id) throw new Error("no trade");
	const d = id.tradeDate;
	expect(
		ids(await clientAt(atEt(d, "20:00")).getTransactions(ACC)),
	).not.toContain(id.transactionId);
	expect(
		ids(await clientAt(atEt(addDays(d, 1), "07:00")).getTransactions(ACC)),
	).toContain(id.transactionId);
});

test("filters, paginates and signs units", async () => {
	const c = clientAt(at("2026-08-31"));
	const all = (await c.getTransactions(ACC)) as Txns;
	const page = (await c.getTransactions(ACC, { offset: 1, limit: 2 })) as Txns;
	expect(page.data).toHaveLength(2);
	expect(page.pagination.total).toBe(all.pagination.total);
	expect(ids(page)).toEqual(ids(all).slice(1, 3));
	const ranged = (await c.getTransactions(ACC, {
		startDate: "2026-02-01",
		endDate: "2026-02-28",
	})) as {
		data: { date: string; units: string }[];
		pagination: { total: number };
	};
	expect(ranged.pagination.total).toBe(ranged.data.length);
	for (const t of ranged.data) {
		expect(t.date >= "2026-02-01" && t.date < "2026-03-01").toBe(true);
		expect(t.units.startsWith("-")).toBe(false);
	}
});

test("holdings equal state at stateDate", async () => {
	const pos = await clientAt(at(D)).getPositions(ACC);
	for (const [sym, h] of state.holdings("ibkr", D)) {
		expect(units(pos, sym)).toBe(h.units.toFixed());
	}
	expect((pos as Pos).data_freshness.as_of).toBe("2026-03-02T22:00:00Z");
});

test("position mismatch fault window", async () => {
	const s = {
		...state,
		script: {
			...BASE,
			faults: [
				{
					kind: "position_mismatch" as const,
					account: "ibkr" as const,
					symbol: "VTI",
					start: "2026-03-10",
					end: "2026-03-20",
					delta: new Decimal("-5"),
				},
			],
		},
	};
	const u = async (d: IsoDate) =>
		units(await clientAt(at(d), prices, s).getPositions(ACC), "VTI");
	const real = (d: IsoDate) => state.holdings("ibkr", d).get("VTI")?.units;
	for (const d of ["2026-03-09", "2026-03-21"])
		expect(await u(d)).toBe(real(d)?.toFixed());
	for (const d of ["2026-03-10", "2026-03-20"])
		expect(await u(d)).toBe(real(d)?.minus(5).toFixed());
	const cost = async (c: MockSnapTradeClient) =>
		((await c.getPositions(ACC)) as Pos).results.find(
			(p) => p.instrument.symbol === "VTI",
		)?.cost_basis;
	for (const d of ["2026-03-10", "2026-03-15", "2026-03-20"]) {
		const faulted = await cost(clientAt(at(d), prices, s));
		expect(faulted).not.toBeNull();
		expect(faulted).toBe(await cost(clientAt(at(d))));
	}
	const unheld = {
		...s,
		script: {
			...BASE,
			faults: [
				{
					kind: "position_mismatch" as const,
					account: "ibkr" as const,
					symbol: "ZZZ",
					start: "2026-03-10",
					delta: new Decimal("5"),
				},
			],
		},
	};
	const zzz = (
		(await clientAt(at("2026-03-12"), prices, unheld).getPositions(ACC)) as Pos
	).results.find((p) => p.instrument.symbol === "ZZZ");
	expect(zzz?.units).toBe("5");
	expect(zzz?.cost_basis).toBeNull();
	const before = ids(
		await clientAt(at("2026-03-12"), prices, s).getTransactions(ACC),
	);
	const plain = ids(await clientAt(at("2026-03-12")).getTransactions(ACC));
	expect(before).toEqual(plain);
});

test("missing cost basis is null", async () => {
	const s = {
		...state,
		script: {
			...BASE,
			faults: [
				{
					kind: "missing_cost_basis" as const,
					account: "ibkr" as const,
					symbol: "VTI",
					start: "2026-05-01",
				},
			],
		},
	};
	const cb = async (d: IsoDate) =>
		((await clientAt(at(d), prices, s).getPositions(ACC)) as Pos).results.find(
			(p) => p.instrument.symbol === "VTI",
		)?.cost_basis;
	expect(await cb("2026-04-30")).not.toBeNull();
	expect(await cb("2026-05-01")).toBeNull();
	expect(await cb("2026-08-01")).toBeNull();
});

test("auth disabled freezes data", async () => {
	const ev = state.events.find(
		(e) =>
			e.accountKey === "ibkr" &&
			e.tradeDate > "2026-05-01" &&
			e.symbol !== null,
	);
	if (!ev) throw new Error("no ibkr event");
	const W0 = addDays(ev.tradeDate, -1);
	const W1 = addDays(ev.tradeDate, 3);
	const s = {
		...state,
		script: {
			...BASE,
			faults: [
				{
					kind: "auth_disabled" as const,
					account: "ibkr" as const,
					start: W0,
					end: W1,
				},
			],
		},
	};
	const c = (d: IsoDate) => clientAt(at(d), prices, s);
	const authOf = async (d: IsoDate) =>
		(
			(await c(d).listAuthorizations()) as {
				id: string;
				disabled: boolean;
				disabled_date: string | null;
			}[]
		).find((x) => x.id === mockId(BASE, "ibkr", "auth"));
	expect((await authOf(addDays(W0, -1)))?.disabled).toBe(false);
	const a = await authOf(addDays(W0, 2));
	expect(a?.disabled).toBe(true);
	expect(a?.disabled_date).toBe(`${W0}T00:00:00Z`);
	expect((await authOf(addDays(W1, 1)))?.disabled).toBe(false);

	const p = (await c(addDays(W0, 2)).getPositions(ACC)) as Pos;
	expect(p.data_freshness.as_of).toBe(`${addDays(W0, -1)}T20:00:00Z`);
	const frozen = state.holdings("ibkr", addDays(W0, -1));
	for (const [sym, h] of frozen) expect(units(p, sym)).toBe(h.units.toFixed());

	const n = async (d: IsoDate) =>
		((await c(d).getTransactions(ACC)) as Txns).pagination.total;
	const inside = state.events.find(
		(e) => e.accountKey === "ibkr" && e.tradeDate >= W0 && e.tradeDate <= W1,
	);
	if (!inside) throw new Error("no event inside the disabled window");
	expect(ids(await c(addDays(W0, 2)).getTransactions(ACC))).not.toContain(
		inside.transactionId,
	);
	const later = ids(await c(addDays(W1, 2)).getTransactions(ACC));
	expect(later.filter((x) => x === inside.transactionId)).toHaveLength(1);
	expect(new Set(later).size).toBe(later.length);
	expect(await n(addDays(W0, 1))).toBe(await n(W1));
	expect(await n(addDays(W1, 2))).toBeGreaterThanOrEqual(await n(W1));
});

test("price null when no market data", async () => {
	const p = makePrices(BASE.startDate, "2026-08-31", ["VTI"]);
	const pos = (await clientAt(at(D), p).getPositions(ACC)) as Pos;
	expect(
		pos.results.find((x) => x.instrument.symbol === "VTI")?.price,
	).toBeNull();
	validate("AllAccountPositionsResponse", pos);
});

test("unknown account throws", async () => {
	await expect(clientAt(at(D)).getPositions("nope")).rejects.toThrow();
});

test("SELL events are emitted with positive units", async () => {
	const sell = state.events.find((e) => e.type === "SELL");
	if (!sell) throw new Error("no SELL in scenario");
	const key = sell.accountKey;
	const r = (await clientAt(at("2026-08-31")).getTransactions(acc(key))) as {
		data: { transaction_id: string; type: string; units: string }[];
	};
	const t = r.data.find((x) => x.transaction_id === sell.transactionId);
	expect(t?.type).toBe("SELL");
	expect(t?.units.startsWith("-")).toBe(false);
	expect(t?.units).toBe(sell.units.abs().toFixed());
});

test.each([
	["inside auth_disabled window", "disabled"],
	["symbol without price", "noprice"],
])("spec validation %s", async (_n, mode) => {
	const s = {
		...state,
		script: {
			...BASE,
			faults:
				mode === "disabled"
					? [
							{
								kind: "auth_disabled" as const,
								account: "ibkr" as const,
								start: "2026-07-14",
								end: "2026-07-18",
							},
						]
					: [],
		},
	};
	const p =
		mode === "noprice"
			? makePrices(BASE.startDate, "2026-08-31", ["VTI"])
			: prices;
	const c = clientAt(at("2026-07-16"), p, s);
	validate("BrokerageAuthorization[]", await c.listAuthorizations());
	validate("Account[]", await c.listAccounts());
	for (const key of ["ibkr", "robinhood", "coinbase"]) {
		validate("Balance[]", await c.getBalances(acc(key)));
		validate("AllAccountPositionsResponse", await c.getPositions(acc(key)));
		validate("AccountTransactionsResponse", await c.getTransactions(acc(key)));
	}
});

test("tiny crypto quantity is emitted in plain notation", async () => {
	const s = {
		...state,
		holdings: () =>
			new Map([
				[
					"BTC",
					{
						units: new Decimal("0.00000001"),
						totalCost: new Decimal("0.0009"),
					},
				],
			]),
	};
	const pos = await clientAt(at(D), prices, s).getPositions(ACC);
	expect(units(pos, "BTC")).toBe("0.00000001");
	const cost = (pos as Pos).results.find((r) => r.instrument.symbol === "BTC");
	expect(cost?.cost_basis).toBe("90000");
});

test("transactions are returned newest first", async () => {
	const c = clientAt(at("2026-08-31"));
	for (const key of ["ibkr", "robinhood", "coinbase"]) {
		const dates = (
			(await c.getTransactions(acc(key))) as { data: { date: string }[] }
		).data.map((t) => t.date);
		expect(dates.length).toBeGreaterThan(1);
		expect(dates).toEqual([...dates].sort().reverse());
		const page = (
			(await c.getTransactions(acc(key), { offset: 1, limit: 2 })) as {
				data: { date: string }[];
			}
		).data.map((t) => t.date);
		expect(page).toEqual(dates.slice(1, 3));
	}
});

test("a reverse split keeps its negative units", async () => {
	const DAY = "2026-04-10";
	const sp = makePrices(BASE.startDate, "2026-08-31", [], {
		JNJ: { [DAY]: "0.5" },
	});
	const st = generate(BASE, sp, "2026-08-31");
	const split = st.events.find((e) => e.type === "SPLIT" && e.symbol === "JNJ");
	if (!split) throw new Error("no JNJ split");
	expect(split.units.isNegative()).toBe(true);
	const r = (await clientAt(at("2026-08-31"), sp, st).getTransactions(ACC)) as {
		data: { transaction_id: string; units: string }[];
	};
	const raw = r.data.find((x) => x.transaction_id === split.transactionId);
	expect(raw?.units).toBe(split.units.toFixed());
	const t = toTransaction(ACC, raw);
	expect(unitEffect(t).equals(split.units)).toBe(true);
	validate("AccountTransactionsResponse", r);
});
