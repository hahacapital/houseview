import type { IsoDate } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { DateTime } from "luxon";
import { expect, test } from "vitest";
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

function makePrices(start: IsoDate, end: IsoDate, skip: string[] = []) {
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
	return new DictPrices(closes);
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
	const s = {
		...state,
		script: {
			...BASE,
			faults: [
				{
					kind: "auth_disabled" as const,
					account: "ibkr" as const,
					start: "2026-07-14",
					end: "2026-07-18",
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
	expect((await authOf("2026-07-13"))?.disabled).toBe(false);
	const a = await authOf("2026-07-16");
	expect(a?.disabled).toBe(true);
	expect(a?.disabled_date).toBe("2026-07-14T00:00:00Z");
	expect((await authOf("2026-07-19"))?.disabled).toBe(false);

	const p = (await c("2026-07-16").getPositions(ACC)) as Pos;
	expect(p.data_freshness.as_of).toBe("2026-07-13T20:00:00Z");
	const frozen = state.holdings("ibkr", "2026-07-13");
	for (const [sym, h] of frozen) expect(units(p, sym)).toBe(h.units.toFixed());

	const n = async (d: IsoDate) =>
		((await c(d).getTransactions(ACC)) as Txns).pagination.total;
	expect(await n("2026-07-15")).toBe(await n("2026-07-18"));
	expect(await n("2026-07-20")).toBeGreaterThanOrEqual(await n("2026-07-18"));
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
