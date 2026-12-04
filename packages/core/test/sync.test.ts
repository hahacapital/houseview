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
import { addDays, atEt, isoUtc } from "../src/time.js";
import { makePrices } from "./support/ledger-home.js";

const BASE = loadScript(scenarioPath("baseline"));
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

test("a later sync the same day appends a version stamped with its time", async () => {
	const ledger = tmp();
	const t1 = atEt("2026-07-16", "07:00");
	const t2 = atEt("2026-07-16", "09:00");
	const r1 = await syncBrokerage(
		new MockSnapTradeClient(state, prices, () => t1),
		ledger,
		t1,
	);
	const r2 = await syncBrokerage(
		new MockSnapTradeClient(state, prices, () => t2),
		ledger,
		t2,
	);
	expect(r2.stateDate).toBe(r1.stateDate);
	expect(ledger.snapshotVersions(r1.stateDate)).toEqual([
		isoUtc(t1),
		isoUtc(t2),
	]);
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
