import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { UtcString } from "@houseview/protocol";
import { SqliteSeriesStore } from "../../src/store/series.js";
import { addDays, atEt, isoUtc } from "../../src/time.js";

// Synthetic daily closes covering the baseline mock scenario (2025-12-01..2026-08-01),
// shared by the core snapshot tests and the evals tests.
export const EQUITIES = [
	"VTI",
	"VXUS",
	"BND",
	"JNJ",
	"PG",
	"KO",
	"XOM",
	"JPM",
	"HD",
];
export const CRYPTO = ["BTC", "ETH"];

/** Synthetic closes for every weekday (equities) / day (crypto), written in one transaction. */
export function writeFixture(
	home: string,
	revise?: { from: string; to: string; availableAt: UtcString },
): number {
	mkdirSync(join(home, "series"), { recursive: true });
	const store = new SqliteSeriesStore(join(home, "series", "series.sqlite"));
	const fetchedAt: UtcString = "2026-08-02T00:00:00Z";
	const obs: Parameters<SqliteSeriesStore["addObservations"]>[0] = [];
	let i = 0;
	for (let d = "2025-12-01"; d <= "2026-08-01"; d = addDays(d, 1), i++) {
		const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
		for (const [k, sym] of [...EQUITIES, ...CRYPTO].entries()) {
			const crypto = CRYPTO.includes(sym);
			if (!crypto && (wd === 0 || wd === 6)) continue;
			const base = sym === "BTC" ? 90000 : sym === "ETH" ? 3000 : 50 + k * 20;
			obs.push({
				seriesId: crypto
					? `coinbase:${sym}-USD:close`
					: `yahoo:${sym}:close_raw`,
				obsDate: d,
				availableAt: crypto
					? `${addDays(d, 1)}T00:00:00Z`
					: isoUtc(atEt(d, "16:00")),
				value: base + ((i * 7 + k * 3) % 11),
				vintage: "",
				fetchedAt,
			});
		}
	}
	// rows only knowable after AS_OF (the fixture's last day's crypto close, plus
	// one equity close for the following Monday)
	obs.push({
		seriesId: "yahoo:VTI:close_raw",
		obsDate: "2026-08-03",
		availableAt: isoUtc(atEt("2026-08-03", "16:00")),
		value: 1,
		vintage: "",
		fetchedAt: "2026-08-04T00:00:00Z",
	});
	for (const sym of [...EQUITIES, ...CRYPTO]) {
		const crypto = CRYPTO.includes(sym);
		store.upsertSeries({
			id: crypto ? `coinbase:${sym}-USD:close` : `yahoo:${sym}:close_raw`,
			name: sym,
			source: crypto ? "coinbase" : "yahoo",
			unit: "USD",
			freq: "D",
			connectorHash: "",
			license: "",
		});
	}
	if (revise) {
		// a later vintage of every equity close in [from, to], doubled
		const revised = obs
			.filter(
				(o) =>
					o.seriesId.startsWith("yahoo:") &&
					o.obsDate >= revise.from &&
					o.obsDate <= revise.to,
			)
			.map((o) => ({
				...o,
				value: (o.value ?? 0) * 2,
				vintage: "r1",
				availableAt: revise.availableAt,
				fetchedAt: revise.availableAt,
			}));
		obs.push(...revised);
	}
	store.addObservations(obs);
	store.close();
	return obs.length;
}
