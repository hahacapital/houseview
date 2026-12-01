import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { runConnector } from "../src/connectors/base.js";
import { CoinbaseDaily } from "../src/connectors/market/coinbase.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { isoUtc } from "../src/time.js";

const NOW = DateTime.fromISO("2024-06-10T20:00:00Z", { zone: "utc" });
const AS_OF = isoUtc(NOW);
const load = (n: string) =>
	JSON.parse(
		readFileSync(
			fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url)),
			"utf8",
		),
	);

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

function setup() {
	const store = new SqliteSeriesStore(":memory:");
	server.use(
		http.get(/\/products\/BTC-USD\/candles/, () =>
			HttpResponse.json(load("coinbase_btc.json")),
		),
	);
	return store;
}
const q = (s: SqliteSeriesStore, id: string) => s.query([id], AS_OF)[id] ?? [];

describe("CoinbaseDaily", () => {
	test("chunks requests over 300 days", async () => {
		const urls: URL[] = [];
		server.use(
			http.get(/\/products\/BTC-USD\/candles/, ({ request }) => {
				urls.push(new URL(request.url));
				return HttpResponse.json([]);
			}),
		);
		// 2023-01-01 .. 2024-02-04 inclusive is 400 days
		await new CoinbaseDaily(["BTC-USD"], () => NOW).fetch(
			"2023-01-01",
			"2024-02-04",
		);
		expect(urls).toHaveLength(2);
		const [a, b] = urls.map((u) => ({
			start: DateTime.fromISO(u.searchParams.get("start") ?? "", {
				zone: "utc",
			}),
			end: DateTime.fromISO(u.searchParams.get("end") ?? "", { zone: "utc" }),
		}));
		expect(a && b).toBeTruthy();
		if (!a || !b) return;
		expect(urls[0]?.searchParams.get("granularity")).toBe("86400");
		expect(a.start.toISODate()).toBe("2023-01-01");
		expect(a.end.diff(a.start, "days").days + 1).toBeLessThanOrEqual(300);
		expect(b.end.toISODate()).toBe("2024-02-04");
		expect(b.end.diff(b.start, "days").days + 1).toBeLessThanOrEqual(300);
		// contiguous and non-overlapping
		expect(a.end.toMillis()).toBeLessThan(b.start.toMillis());
		expect(b.start.diff(a.end, "days").days).toBe(1);
	});

	test("close available next UTC midnight", async () => {
		const store = setup();
		await runConnector(
			new CoinbaseDaily(["BTC-USD"], () => NOW),
			store,
			"2024-06-03",
			undefined,
			NOW,
		);
		const close = q(store, "coinbase:BTC-USD:close");
		const open = q(store, "coinbase:BTC-USD:open");
		expect(close[0]?.obsDate).toBe("2024-06-03");
		expect(close[0]?.availableAt).toBe("2024-06-04T00:00:00Z");
		expect(open[0]?.availableAt).toBe("2024-06-03T00:00:00Z");
		expect(open[0]?.value).toBe(67500);
		expect(close[0]?.value).toBe(69500.5);
	});

	test("normalized rows ascending", async () => {
		const store = setup();
		await runConnector(
			new CoinbaseDaily(["BTC-USD"], () => NOW),
			store,
			"2024-06-03",
			undefined,
			NOW,
		);
		const dates = q(store, "coinbase:BTC-USD:close").map((p) => p.obsDate);
		expect(dates).toEqual(["2024-06-03", "2024-06-04", "2024-06-05"]);
	});

	test("series meta", () => {
		const m = new CoinbaseDaily(["BTC-USD"], () => NOW).series();
		expect(m.map((s) => s.id)).toEqual([
			"coinbase:BTC-USD:open",
			"coinbase:BTC-USD:close",
		]);
		expect(m[0]).toMatchObject({
			name: "BTC-USD open (Coinbase)",
			unit: "USD",
			freq: "D",
			source: "coinbase",
		});
	});

	test("rows are filtered to the requested range", async () => {
		setup();
		const rows = await new CoinbaseDaily(["BTC-USD"], () => NOW).fetch(
			"2024-06-04",
			"2024-06-04",
		);
		expect(rows).toHaveLength(2); // open + close for 06-04 only
	});

	test("until defaults to now's UTC date", async () => {
		const urls: URL[] = [];
		server.use(
			http.get(/\/products\/BTC-USD\/candles/, ({ request }) => {
				urls.push(new URL(request.url));
				return HttpResponse.json([]);
			}),
		);
		await new CoinbaseDaily(["BTC-USD"], () => NOW).fetch("2024-06-09");
		expect(urls[0]?.searchParams.get("end")).toBe("2024-06-10T00:00:00Z");
	});

	test("in-progress day: open stored, partial close not; final close lands next day", async () => {
		const store = new SqliteSeriesStore(":memory:");
		const day = 1718000000 - (1718000000 % 86400); // 2024-06-10T00:00Z
		let close = 111;
		server.use(
			http.get(/\/products\/BTC-USD\/candles/, () =>
				HttpResponse.json([[day, 1, 2, 100, close, 5]]),
			),
		);
		const c = new CoinbaseDaily(["BTC-USD"], () => NOW);
		await runConnector(c, store, "2024-06-10", undefined, NOW);
		const asOfLater = isoUtc(NOW.plus({ days: 2 }));
		expect(store.query(["coinbase:BTC-USD:open"], asOfLater)).toMatchObject({
			"coinbase:BTC-USD:open": [{ obsDate: "2024-06-10", value: 100 }],
		});
		expect(
			store.query(["coinbase:BTC-USD:close"], asOfLater)[
				"coinbase:BTC-USD:close"
			],
		).toEqual([]);
		close = 150;
		const next = NOW.plus({ days: 1 });
		await runConnector(
			new CoinbaseDaily(["BTC-USD"], () => next),
			store,
			"2024-06-10",
			undefined,
			next,
		);
		expect(
			store.query(["coinbase:BTC-USD:close"], asOfLater)[
				"coinbase:BTC-USD:close"
			],
		).toMatchObject([{ obsDate: "2024-06-10", value: 150 }]);
	});

	test("coinbase error body gives a readable error", async () => {
		server.use(
			http.get(/\/products\/ZZZ-USD\/candles/, () =>
				HttpResponse.json({ message: "NotFound" }),
			),
		);
		await expect(
			new CoinbaseDaily(["ZZZ-USD"], () => NOW).fetch("2024-06-03"),
		).rejects.toThrow("Coinbase error for ZZZ-USD: NotFound");
	});

	test("test() reports ok on happy path", async () => {
		setup();
		const r = await new CoinbaseDaily(["BTC-USD"], () => NOW).test();
		expect(r.ok).toBe(true);
	});
});
