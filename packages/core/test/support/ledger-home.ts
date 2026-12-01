import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsoDate } from "@houseview/protocol";
import { MockSnapTradeClient } from "../../src/connectors/mock-snaptrade/client.js";
import { generate } from "../../src/connectors/mock-snaptrade/generator.js";
import {
	loadScript,
	scenarioPath,
} from "../../src/connectors/mock-snaptrade/script.js";
import { runDailyReconcile } from "../../src/ledger/reconcile.js";
import { syncBrokerage } from "../../src/ledger/sync.js";
import { Ledger } from "../../src/store/ledger.js";
import { addDays, atEt } from "../../src/time.js";
import { DictPrices } from "./dict-prices.js";

export const SYMS = [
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

export function makePrices(start: IsoDate, end: IsoDate) {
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

/** Baseline scenario synced daily (07:00 ET) over the given windows, reconciling after each sync. */
export async function buildLedgerHome(
	windows: [IsoDate, IsoDate][],
): Promise<{ home: string; ledger: Ledger }> {
	const script = loadScript(scenarioPath("baseline"));
	const end: IsoDate = "2026-08-31";
	const prices = makePrices(script.startDate, end);
	const state = generate(script, prices, end);
	const home = mkdtempSync(join(tmpdir(), "hv-home-"));
	const ledger = new Ledger(home);
	for (const [first, last] of windows) {
		for (let d = first; d <= last; d = addDays(d, 1)) {
			const now = atEt(d, "07:00");
			await syncBrokerage(
				new MockSnapTradeClient(state, prices, () => now),
				ledger,
				now,
			);
			runDailyReconcile(ledger, now, prices);
		}
	}
	return { home, ledger };
}
