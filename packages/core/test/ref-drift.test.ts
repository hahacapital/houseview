import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate, Num } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { DateTime } from "luxon";
import { beforeAll, describe, expect, test } from "vitest";
import { MockSnapTradeClient } from "../src/connectors/mock-snaptrade/client.js";
import { generate } from "../src/connectors/mock-snaptrade/generator.js";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import { syncBrokerage } from "../src/ledger/sync.js";
import type { EventStore } from "../src/store/events.js";
import { Ledger } from "../src/store/ledger.js";
import { addDays, atEt } from "../src/time.js";
import type { ToolContext } from "../src/tools/context.js";
import { portfolioChanges, portfolioGet } from "../src/tools/portfolio.js";
import { RefNotFound, resolveRef } from "../src/tools/refs.js";
import { makePrices } from "./support/ledger-home.js";

/** The broker answers as if half of every JPM lot had been sold since. */
class HalfJpmClient extends MockSnapTradeClient {
	override async getPositions(accountId: string): Promise<unknown> {
		const r = (await super.getPositions(accountId)) as {
			results: { instrument: { symbol?: string }; units: string }[];
		};
		for (const p of r.results)
			if (p.instrument.symbol === "JPM")
				p.units = new Decimal(p.units).div(2).toString();
		return r;
	}
}

const D: IsoDate = "2026-07-16";
const FROM: IsoDate = "2026-07-11";
const script = loadScript(scenarioPath("baseline"));
const prices = makePrices(script.startDate, "2026-08-31");
const state = generate(script, prices, "2026-08-31");

let now: DateTime;
let ledger: Ledger;
let ctx: ToolContext;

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

function expectResolvesTo(nums: Num[]) {
	expect(nums.length).toBeGreaterThan(0);
	for (const n of nums) {
		const r = resolveRef(ctx, n.ref);
		expect(r === null ? null : String(r), n.ref).toBe(
			n.value === null ? null : String(n.value),
		);
	}
}

const sync = (client: MockSnapTradeClient) =>
	syncBrokerage(client, ledger, now);
const jpm = (v: ReturnType<typeof portfolioGet>) =>
	v.holdings.find((h) => h.symbol === "JPM");

let first: Num[];
let firstJpm: string;

beforeAll(async () => {
	ledger = new Ledger(mkdtempSync(join(tmpdir(), "hv-drift-")));
	ctx = {
		ledger,
		series: undefined as never,
		events: undefined as unknown as EventStore,
		clock: () => now,
		dataengine: undefined as never,
		home: "",
	};
	for (let d: IsoDate = "2026-07-06"; d <= D; d = addDays(d, 1)) {
		now = atEt(d, "07:00");
		await sync(new MockSnapTradeClient(state, prices, () => now));
	}
	// D 18:00 ET: the first same-day sync of D, then answer from it
	now = atEt(D, "18:00");
	await sync(new MockSnapTradeClient(state, prices, () => now));
	const pf = portfolioGet(ctx, {});
	firstJpm = jpm(pf)?.units.value as string;
	first = collectNums([pf, portfolioChanges(ctx, { from: FROM, to: D })]);
	// D 20:00 ET: a second sync of the same day sees JPM halved
	now = atEt(D, "20:00");
	await sync(new HalfJpmClient(state, prices, () => now));
}, 120_000);

describe("refs do not drift after a second same-day sync", () => {
	test("the day now has two snapshot versions", () => {
		expect(ledger.snapshotVersions(D)).toHaveLength(2);
	});

	test("every pos, cash, pf and chg ref from the first answer still resolves to its value", () => {
		const kinds = new Set(first.map((n) => n.ref.split(":")[0]));
		expect([...kinds].sort()).toEqual(["cash", "chg", "pf", "pos"]);
		expectResolvesTo(first);
	});

	test("a fresh answer sees the new holdings and its refs resolve too", () => {
		const pf = portfolioGet(ctx, {});
		expect(jpm(pf)?.units.value).toBe(new Decimal(firstJpm).div(2).toString());
		expectResolvesTo(
			collectNums([pf, portfolioChanges(ctx, { from: FROM, to: D })]),
		);
	});

	test("versioned refs name the sync they read", () => {
		const pf = portfolioGet(ctx, {});
		const pos = jpm(pf)?.byAccount[0]?.units.ref as string;
		const [v1, v2] = ledger.snapshotVersions(D) as [string, string];
		expect(pos).toContain(`${D}@${encodeURIComponent(v2)}`);
		const old = first.find(
			(n) => n.ref.startsWith("pos:") && n.ref.includes(":JPM:units"),
		) as Num;
		expect(old.ref).toContain(`${D}@${encodeURIComponent(v1)}`);
	});

	test("unversioned pos/cash and unpinned chg refs still resolve, to the newest data", () => {
		const pf = portfolioGet(ctx, {});
		const h = jpm(pf);
		const acc = h?.byAccount[0]?.accountId as string;
		expect(resolveRef(ctx, `pos:${acc}:${D}:JPM:units`)).toBe(
			h?.byAccount[0]?.units.value,
		);
		const cash = pf.accounts.find((a) => a.id === acc)?.cash?.value;
		expect(resolveRef(ctx, `cash:${acc}:${D}`)).toBe(cash);
		const chg = portfolioChanges(ctx, { from: FROM, to: D }).changes.find(
			(c) => c.symbol === "JPM",
		);
		expect(resolveRef(ctx, `chg:${FROM}:${D}:JPM:unitsDelta`)).toBe(
			chg?.unitsDelta.value,
		);
	});

	test("a pinned chg instant that is malformed or after now is not found", () => {
		const enc = encodeURIComponent;
		const ok = enc("2026-07-16T22:00:00Z");
		for (const bad of ["2030-01-01T00:00:00Z", "yesterday"])
			expect(() =>
				resolveRef(ctx, `chg:${FROM}@${ok}:${D}@${enc(bad)}:JPM:unitsDelta`),
			).toThrow(RefNotFound);
	});
});
