import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PositionSnapshot } from "@houseview/protocol";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import {
	ClosesNotYetAvailable,
	NEW_SERIES_DAYS,
	requireLatestCloses,
	type SyncDeps,
	syncSeries,
	writeInstantStamp,
} from "../src/jobs/sync.js";
import { MissingSecret, type SecretProvider } from "../src/secrets.js";
import { EventStore } from "../src/store/events.js";
import { Ledger } from "../src/store/ledger.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { addDays, atEt } from "../src/time.js";
import { DictPrices } from "./support/dict-prices.js";

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const noSecrets: SecretProvider = {
	get: (name) => {
		throw new MissingSecret(name);
	},
};

function deps(now: DateTime): SyncDeps & { series: SqliteSeriesStore } {
	const home = mkdtempSync(join(tmpdir(), "hv-jobs-sync-"));
	const db = join(home, "series.sqlite");
	return {
		home,
		series: new SqliteSeriesStore(db),
		events: new EventStore(db),
		ledger: new Ledger(home),
		secrets: noSecrets,
		clock: () => now,
	};
}

function seed(
	store: SqliteSeriesStore,
	id: string,
	dates: string[],
	source = "yahoo",
): void {
	store.upsertSeries({
		id,
		name: id,
		source,
		unit: "USD",
		freq: "D",
		connectorHash: "",
		license: "",
	});
	store.addObservations(
		dates.map((d) => ({
			seriesId: id,
			obsDate: d,
			availableAt: `${d}T21:00:00Z`,
			value: 100,
			vintage: "",
			fetchedAt: `${d}T22:00:00Z`,
		})),
	);
}

test("syncSeries without since starts each series at its own last stored date", async () => {
	const now = DateTime.fromISO("2026-12-03T23:30:00Z", { zone: "utc" });
	const d = deps(now);
	for (const k of ["close_raw", "open_raw"]) {
		seed(d.series, `yahoo:JPM:${k}`, ["2026-11-19", "2026-11-20"]);
		seed(d.series, `yahoo:KO:${k}`, ["2026-11-24", "2026-11-25"]);
	}
	for (const k of ["open", "close"])
		seed(d.series, `coinbase:BTC-USD:${k}`, ["2026-12-01"], "coinbase");
	const yahoo = new Map<string, string>();
	const coinbase = new Map<string, string>();
	server.use(
		http.get(
			/query1\.finance\.yahoo\.com\/v8\/finance\/chart\//,
			({ request }) => {
				const u = new URL(request.url);
				const sym = decodeURIComponent(u.pathname.split("/").at(-1) as string);
				yahoo.set(sym, u.searchParams.get("period1") as string);
				return HttpResponse.json({
					chart: {
						result: [{ timestamp: [], indicators: { quote: [{}] } }],
						error: null,
					},
				});
			},
		),
		http.get(/api\.exchange\.coinbase\.com\/products\//, ({ request }) => {
			const u = new URL(request.url);
			const p = decodeURIComponent(u.pathname.split("/")[2] as string);
			if (!coinbase.has(p))
				coinbase.set(p, u.searchParams.get("start") as string);
			return HttpResponse.json([]);
		}),
	);
	const rs = await syncSeries(d);
	const p1 = (date: string) =>
		String(Math.floor(atEt(date, "00:00").toSeconds()));
	expect(yahoo.get("JPM")).toBe(p1("2026-11-20"));
	expect(yahoo.get("KO")).toBe(p1("2026-11-25"));
	// Never stored: from today − 400 days.
	expect(yahoo.get("HD")).toBe(p1(addDays("2026-12-03", -NEW_SERIES_DAYS)));
	expect(coinbase.get("BTC-USD")).toBe("2026-12-01T00:00:00Z");
	expect(rs.find((r) => r.connector === "yahoo:JPM")).toEqual({
		connector: "yahoo:JPM",
		since: "2026-11-20",
		added: 0,
	});
	expect(rs.every((r) => r.error === undefined)).toBe(true);
	// Without the FRED key FRED is skipped, not failed.
	expect(rs.some((r) => r.connector.startsWith("fred"))).toBe(false);
});

test("syncSeries with since uses it for every connector", async () => {
	const now = DateTime.fromISO("2026-12-03T23:30:00Z", { zone: "utc" });
	const d = deps(now);
	const seen: string[] = [];
	const rs = await syncSeries(
		{
			...d,
			connectors: () => [
				{
					id: "x",
					series: () => [],
					fetch: async (since) => {
						seen.push(since);
						return [];
					},
					normalize: () => [],
					test: async () => ({ ok: true, detail: "" }),
				},
			],
		},
		{ since: "2026-01-02" },
	);
	expect(seen).toEqual(["2026-01-02"]);
	expect(rs).toEqual([{ connector: "x", added: 0 }]);
});

const script = loadScript(scenarioPath("baseline"));

test("mock sync on Thanksgiving evening needs Wednesday's close, not Thursday's", () => {
	const thu = DateTime.fromISO("2025-11-27T23:00:00Z", { zone: "utc" }); // 18:00 ET
	const crypto = {
		BTC: { "2025-11-26": "90000" },
		ETH: { "2025-11-26": "3000" },
	};
	const withWed = new DictPrices({ KO: { "2025-11-26": "60" }, ...crypto });
	expect(() => requireLatestCloses(script, withWed, thu)).not.toThrow();
	const noWed = new DictPrices({ KO: { "2025-11-25": "60" }, ...crypto });
	let err: unknown;
	try {
		requireLatestCloses(script, noWed, thu);
	} catch (e) {
		err = e;
	}
	expect(err).toBeInstanceOf(ClosesNotYetAvailable);
	expect(String(err)).toMatch(/equity close for 2025-11-26/);
});

test("the daemon's snapshot stamp is after the write instant and after the newest version", () => {
	const now = DateTime.fromISO("2026-12-03T23:30:00.400Z", { zone: "utc" });
	const d = deps(now);
	const stamp = writeInstantStamp(d.ledger, d.clock);
	const snaps: PositionSnapshot[] = [];
	const first = stamp("2026-12-03");
	expect(first).toBe("2026-12-03T23:30:01Z");
	d.ledger.writeSnapshot("2026-12-03", snaps, first);
	// A second sync in the same second still makes a new version.
	const second = stamp("2026-12-03");
	expect(second).toBe("2026-12-03T23:30:02Z");
	d.ledger.writeSnapshot("2026-12-03", snaps, second);
	expect(d.ledger.snapshotVersions("2026-12-03")).toEqual([first, second]);
});
