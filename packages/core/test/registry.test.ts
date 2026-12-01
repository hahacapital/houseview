import { DateTime } from "luxon";
import { afterEach, expect, test, vi } from "vitest";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import { defaultConnectors } from "../src/connectors/registry.js";
import { EnvSecretProvider } from "../src/secrets.js";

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

test("FRED is skipped with a stderr warning when the key is missing", () => {
	vi.stubEnv("FRED_API_KEY", "");
	const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	const cs = defaultConnectors(script, new EnvSecretProvider(), now);
	expect(cs.map((c) => c.id)).toEqual(["yahoo", "coinbase"]);
	expect(err).toHaveBeenCalledTimes(1);
	expect(String(err.mock.calls[0]?.[0])).toMatch(/FRED_API_KEY/);
});
