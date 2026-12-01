import { expect, test } from "vitest";
import { SeriesPriceSource } from "../src/connectors/mock-snaptrade/prices.js";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import type { SeriesStore } from "../src/store/series.js";

test("SeriesPriceSource maps ids, caches per series, handles lastClose", () => {
	const calls: string[] = [];
	const data: Record<string, { obsDate: string; value: number | null }[]> = {
		"yahoo:VTI:close_raw": [
			{ obsDate: "2026-01-02", value: 300.5 },
			{ obsDate: "2026-01-05", value: 301 },
			{ obsDate: "2026-01-06", value: null },
		],
		"yahoo:VTI:dividend_raw": [{ obsDate: "2026-01-05", value: 0.8 }],
		"yahoo:VTI:split": [{ obsDate: "2026-01-05", value: 3 }],
		"coinbase:BTC-USD:close": [{ obsDate: "2026-01-03", value: 90000 }],
	};
	const store = {
		query(ids: string[]) {
			calls.push(...ids);
			return Object.fromEntries(
				ids.map((i) => [
					i,
					(data[i] ?? []).map((p) => ({ ...p, availableAt: "", vintage: "" })),
				]),
			);
		},
	} as unknown as SeriesStore;
	const ps = new SeriesPriceSource(
		store,
		"2026-12-01T00:00:00Z",
		loadScript(scenarioPath("baseline")),
	);
	expect(ps.rawClose("VTI", "2026-01-02")?.toString()).toBe("300.5");
	expect(ps.rawClose("VTI", "2026-01-03")).toBeNull();
	expect(ps.rawClose("VTI", "2026-01-06")).toBeNull();
	expect(ps.lastClose("VTI", "2026-01-04")?.toString()).toBe("300.5");
	expect(ps.lastClose("VTI", "2026-01-31")?.toString()).toBe("301");
	expect(ps.lastClose("VTI", "2026-01-01")).toBeNull();
	expect(ps.dividend("VTI", "2026-01-05")?.toString()).toBe("0.8");
	expect(ps.splitRatio("VTI", "2026-01-05")?.toString()).toBe("3");
	expect(ps.rawClose("BTC", "2026-01-03")?.toString()).toBe("90000");
	expect(ps.dividend("BTC", "2026-01-03")).toBeNull();
	ps.rawClose("VTI", "2026-01-02");
	expect(calls.filter((c) => c === "yahoo:VTI:close_raw")).toHaveLength(1);
});
