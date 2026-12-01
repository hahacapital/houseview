import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "@houseview/protocol";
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

function makePrices(start: IsoDate, end: IsoDate) {
	const closes: Record<string, Record<string, string>> = {};
	let i = 0;
	for (let d = start; d <= end; d = addDays(d, 1), i++) {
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
	return new DictPrices(closes);
}

const END: IsoDate = "2026-08-31";
const prices = makePrices(BASE.startDate, END);
const state = generate(BASE, prices, END);
const tmp = () => new Ledger(mkdtempSync(join(tmpdir(), "hv-sync-")));
const key = (t: { accountId: string; transactionId: string }) =>
	`${t.accountId}|${t.transactionId}`;

test("rerun same day is idempotent", async () => {
	const now = atEt("2026-07-16", "07:00");
	const client = new MockSnapTradeClient(state, prices, () => now);
	const ledger = tmp();
	const first = await syncBrokerage(client, ledger, now);
	expect(first.newTransactions).toBeGreaterThan(0);
	const snap1 = ledger.readSnapshot(first.stateDate);
	const second = await syncBrokerage(client, ledger, now);
	expect(second.newTransactions).toBe(0);
	expect(ledger.readSnapshot(second.stateDate)).toEqual(snap1);
	expect(snap1?.some((s) => s.cash !== null)).toBe(true);
});

test("daily sync over a month matches generator", async () => {
	const first: IsoDate = "2026-07-01";
	const last: IsoDate = "2026-07-31";
	const ledger = tmp();
	for (let d = first; d <= last; d = addDays(d, 1)) {
		const now = atEt(d, "07:00");
		await syncBrokerage(
			new MockSnapTradeClient(state, prices, () => now),
			ledger,
			now,
		);
	}
	const cutoff = addDays(last, -1);
	const expected = state.events
		.filter((e) => e.tradeDate <= cutoff)
		.map((e) =>
			key({
				accountId: mockId(BASE, e.accountKey, "account"),
				transactionId: e.transactionId,
			}),
		)
		.sort();
	const actual = ledger.transactions().map(key).sort();
	expect(expected.length).toBeGreaterThan(0);
	expect(actual).toEqual(expected);
});

test("disabled account reported stale", async () => {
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
	const now = atEt("2026-07-16", "07:00");
	const ledger = tmp();
	const r = await syncBrokerage(
		new MockSnapTradeClient(s, prices, () => now),
		ledger,
		now,
	);
	expect(r.staleAccounts).toEqual([mockId(BASE, "ibkr", "account")]);
	const snap = ledger
		.readSnapshot(r.stateDate)
		?.find((x) => x.accountId === mockId(BASE, "ibkr", "account"));
	expect(snap?.asOf).toBe("2026-07-13T20:00:00Z");
});

test("pagination followed", async () => {
	const now = atEt("2026-07-16", "07:00");
	const small = new MockSnapTradeClient(state, prices, () => now, {
		maxPageSize: 2,
	});
	const a = tmp();
	const b = tmp();
	await syncBrokerage(small, a, now);
	await syncBrokerage(
		new MockSnapTradeClient(state, prices, () => now),
		b,
		now,
	);
	const total = b.transactions().length;
	expect(total).toBeGreaterThan(2);
	expect(a.transactions().map(key).sort()).toEqual(
		b.transactions().map(key).sort(),
	);
});

test("pagination without total pages until a short page", async () => {
	const now = atEt("2026-07-16", "07:00");
	const inner = new MockSnapTradeClient(state, prices, () => now);
	const requested: (number | undefined)[] = [];
	const noTotal: typeof inner = Object.assign(Object.create(inner), {
		async getTransactions(
			id: string,
			q: Parameters<typeof inner.getTransactions>[1],
		) {
			requested.push(q?.limit);
			const r = (await inner.getTransactions(id, q)) as {
				data: unknown[];
				pagination: Record<string, unknown>;
			};
			const { total: _drop, ...pagination } = r.pagination;
			return { data: r.data, pagination };
		},
	});
	const a = tmp();
	const b = tmp();
	await syncBrokerage(noTotal, a, now, { pageSize: 2 });
	await syncBrokerage(inner, b, now);
	expect(b.transactions().length).toBeGreaterThan(2);
	expect(a.transactions().map(key).sort()).toEqual(
		b.transactions().map(key).sort(),
	);
	expect(requested.every((l) => l === 2)).toBe(true);
});
