import { DateTime } from "luxon";
import { afterEach, expect, test, vi } from "vitest";
import { SeriesPriceSource } from "../src/connectors/mock-snaptrade/prices.js";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import { defaultConnectors } from "../src/connectors/registry.js";
import { EnvSecretProvider } from "../src/secrets.js";
import type { SeriesStore } from "../src/store/series.js";

const script = loadScript(scenarioPath("baseline"));
const now = () => DateTime.utc();
const ids = (cs: ReturnType<typeof defaultConnectors>, prefix: string) =>
	cs.filter((c) => c.id === prefix).flatMap((c) => c.series().map((s) => s.id));

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

test("equities go to Yahoo, crypto to Coinbase as {SYM}-USD", () => {
	vi.stubEnv("FRED_API_KEY", "k");
	const cs = defaultConnectors(script, new EnvSecretProvider(), now);
	expect(cs.map((c) => c.id)).toEqual(["yahoo", "coinbase", "fred"]);
	const yahoo = ids(cs, "yahoo");
	expect(yahoo).toContain("yahoo:KO:close_raw");
	expect(yahoo).toContain("yahoo:HD:close_raw");
	expect(yahoo.some((i) => i.includes("BTC"))).toBe(false);
	expect(ids(cs, "coinbase").sort()).toEqual([
		"coinbase:BTC-USD:close",
		"coinbase:BTC-USD:open",
		"coinbase:ETH-USD:close",
		"coinbase:ETH-USD:open",
	]);
	expect(ids(cs, "fred")).toContain("fred:CPIAUCSL");
});

test("extra symbols and fred ids are merged", () => {
	vi.stubEnv("FRED_API_KEY", "k");
	const cs = defaultConnectors(script, new EnvSecretProvider(), now, {
		symbols: ["WMT", "JBHT", "WMT", "KO"],
		fred: ["FRGEXPUSM649NCIS", "UNRATE"],
	});
	const yahoo = ids(cs, "yahoo");
	for (const s of ["WMT", "JBHT", "KO"])
		expect(yahoo.filter((i) => i === `yahoo:${s}:close_raw`)).toHaveLength(1);
	const fred = ids(cs, "fred");
	expect(fred.filter((i) => i === "fred:FRGEXPUSM649NCIS")).toHaveLength(1);
	expect(fred.filter((i) => i === "fred:UNRATE")).toHaveLength(1);
	expect(fred).toContain("fred:CPIAUCSL");
});

test("FRED is skipped with a stderr warning when the key is missing", () => {
	vi.stubEnv("FRED_API_KEY", "");
	const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const cs = defaultConnectors(script, new EnvSecretProvider(), now);
	expect(cs.map((c) => c.id)).toEqual(["yahoo", "coinbase"]);
	expect(err).toHaveBeenCalledTimes(1);
	expect(String(err.mock.calls[0]?.[0])).toMatch(/FRED_API_KEY/);
});

test("a third crypto symbol goes to Coinbase and is priced from Coinbase", () => {
	vi.stubEnv("FRED_API_KEY", "");
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const three = {
		...script,
		kinds: { ...script.kinds, SOL: "crypto" as const },
		accounts: script.accounts.map((a) =>
			a.key === "coinbase"
				? { ...a, universe: [...a.universe, "SOL", "DOGE"] } // DOGE: kind from assetKind
				: a,
		),
	};
	const cs = defaultConnectors(three, new EnvSecretProvider(), now);
	const coinbase = ids(cs, "coinbase");
	expect(coinbase).toContain("coinbase:SOL-USD:close");
	expect(coinbase).toContain("coinbase:DOGE-USD:close");
	expect(ids(cs, "yahoo").some((i) => /SOL|DOGE/.test(i))).toBe(false);

	const asked: string[] = [];
	const store = {
		query(q: string[]) {
			asked.push(...q);
			return Object.fromEntries(q.map((i) => [i, []]));
		},
	} as unknown as SeriesStore;
	const ps = new SeriesPriceSource(store, "2026-01-01T00:00:00Z", three);
	for (const s of ["SOL", "DOGE", "BTC", "KO"]) ps.rawClose(s, "2025-12-31");
	expect(ps.splitRatio("SOL", "2025-12-31")).toBeNull();
	expect(asked).toEqual([
		"coinbase:SOL-USD:close",
		"coinbase:DOGE-USD:close",
		"coinbase:BTC-USD:close",
		"yahoo:KO:close_raw",
	]);
	// every symbol the registry fetches is the one prices reads
	const closes = [...coinbase, ...ids(cs, "yahoo")].filter((i) =>
		/:close(_raw)?$/.test(i),
	);
	expect(closes).toEqual(expect.arrayContaining(asked));
});
