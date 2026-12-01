import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { delay, HttpResponse, http, passthrough } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { PartialFetchError, runConnector } from "../src/connectors/base.js";
import { getJson, HttpError } from "../src/connectors/http.js";
import { YahooDaily } from "../src/connectors/market/yahoo.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { atEt, isoUtc } from "../src/time.js";

const NOW = DateTime.fromISO("2024-06-10T20:00:00Z", { zone: "utc" });
const D1 = "2024-06-03";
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
		http.get(/\/chart\/WMT/, () => HttpResponse.json(load("yahoo_split.json"))),
	);
	return store;
}
const q = (s: SqliteSeriesStore, id: string) =>
	s.query([id], isoUtc(NOW))[id] ?? [];

describe("YahooDaily", () => {
	test("unadjusts prices before split", async () => {
		const store = setup();
		await runConnector(
			new YahooDaily(["WMT"], () => NOW),
			store,
			D1,
			undefined,
			NOW,
		);
		const pts = q(store, "yahoo:WMT:close_raw");
		expect(pts[0]?.value).toBeCloseTo(3 * 20.0);
		expect(pts[2]?.value).toBeCloseTo(61.0);
		expect(pts).toHaveLength(4);
		expect(q(store, "yahoo:WMT:dividend_raw")[0]?.value).toBeCloseTo(0.6);
		expect(q(store, "yahoo:WMT:open_raw")[0]?.value).toBeCloseTo(60.3);
		const split = q(store, "yahoo:WMT:split");
		expect(split).toHaveLength(1);
		expect(split[0]?.value).toBe(3);
		expect(split[0]?.obsDate).toBe("2024-06-05");
		expect(split[0]?.availableAt).toBe(isoUtc(atEt("2024-06-05", "09:30")));
	});

	test("request always reaches now", async () => {
		const store = setup();
		let url: URL | undefined;
		server.use(
			http.get(/\/chart\/WMT/, ({ request }) => {
				url = new URL(request.url);
				return HttpResponse.json(load("yahoo_split.json"));
			}),
		);
		await runConnector(
			new YahooDaily(["WMT"], () => NOW),
			store,
			D1,
			"2024-06-04",
			NOW,
		);
		expect(Number(url?.searchParams.get("period2"))).toBeGreaterThanOrEqual(
			NOW.toSeconds(),
		);
		expect(Number(url?.searchParams.get("period1"))).toBe(
			atEt(D1, "00:00").toSeconds(),
		);
		// until filters rows, not the request
		const closes = q(store, "yahoo:WMT:close_raw");
		expect(closes).toHaveLength(2);
		// the 06-05 split is after `until` but must still un-adjust these
		expect(closes.map((p) => p.value)).toEqual([60, 61.2]);
	});

	test("availableAt is 09:30 ET for open, 16:00 ET for close", async () => {
		const store = setup();
		await runConnector(
			new YahooDaily(["WMT"], () => NOW),
			store,
			D1,
			undefined,
			NOW,
		);
		expect(q(store, "yahoo:WMT:close_raw")[0]?.availableAt).toBe(
			isoUtc(atEt(D1, "16:00")),
		);
		expect(q(store, "yahoo:WMT:open_raw")[0]?.availableAt).toBe(
			isoUtc(atEt(D1, "09:30")),
		);
	});

	test("close is not stored before it is available (12:00 ET)", async () => {
		const store = new SqliteSeriesStore(":memory:");
		const fx = load("yahoo_split.json");
		fx.chart.result[0].indicators.quote[0].close[4] = 61.3; // 2024-06-07
		server.use(http.get(/\/chart\/WMT/, () => HttpResponse.json(fx)));
		const now = atEt("2024-06-07", "12:00");
		await runConnector(
			new YahooDaily(["WMT"], () => now),
			store,
			"2024-06-07",
			undefined,
			now,
		);
		const asOf = isoUtc(now.plus({ days: 2 }));
		expect(
			store.query(["yahoo:WMT:open_raw"], asOf)["yahoo:WMT:open_raw"],
		).toHaveLength(1);
		expect(
			store.query(["yahoo:WMT:close_raw"], asOf)["yahoo:WMT:close_raw"],
		).toEqual([]);
	});

	test("yahoo error body gives a readable error", async () => {
		server.use(
			http.get(/\/chart\/ZZZ/, () =>
				HttpResponse.json({
					chart: {
						result: null,
						error: { code: "Not Found", description: "No data found" },
					},
				}),
			),
		);
		await expect(new YahooDaily(["ZZZ"], () => NOW).fetch(D1)).rejects.toThrow(
			"Yahoo error for ZZZ: Not Found No data found",
		);
	});

	test("test() reports ok on happy path", async () => {
		setup();
		const r = await new YahooDaily(["WMT"], () => NOW).test();
		expect(r.ok).toBe(true);
	});

	test("one failing symbol does not lose the others", async () => {
		const store = setup();
		server.use(
			http.get(/\/chart\/ZZZ/, () =>
				HttpResponse.text("boom", { status: 500 }),
			),
		);
		const err = await runConnector(
			new YahooDaily(["ZZZ", "WMT"], () => NOW),
			store,
			D1,
			undefined,
			NOW,
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(PartialFetchError);
		const p = err as PartialFetchError;
		expect(p.message).toContain("Yahoo error for ZZZ: HTTP 500");
		expect(p.message).not.toContain("WMT");
		expect(p.added).toBeGreaterThan(0);
		expect(q(store, "yahoo:WMT:close_raw")).toHaveLength(4);
	});
});

describe("getJson", () => {
	test("body read timeout maps to the clear error", async () => {
		// real local server: the headers arrive, the body stalls
		const srv = createServer((_req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.write("{");
		});
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
		const { port } = srv.address() as AddressInfo;
		server.use(http.get(/127\.0\.0\.1/, () => passthrough()));
		try {
			const err = await getJson(
				`http://127.0.0.1:${port}/x?api_key=SECRET123`,
				{
					redact: ["api_key"],
					timeoutMs: 100,
				},
			).catch((e: unknown) => e);
			expect((err as Error).message).toBe(
				`request timed out for http://127.0.0.1:${port}/x?api_key=***`,
			);
		} finally {
			srv.closeAllConnections();
			srv.close();
		}
	});

	test("malformed url does not leak secrets", async () => {
		const err = await getJson("not a url?api_key=SECRET123", {
			redact: ["api_key"],
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).not.toContain("SECRET123");
	});

	test("timeout throws with redacted url", async () => {
		server.use(
			http.get("https://example.test/slow", async () => {
				await delay(500);
				return HttpResponse.json({});
			}),
		);
		const err = await getJson("https://example.test/slow?api_key=SECRET123", {
			redact: ["api_key"],
			timeoutMs: 20,
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		const msg = (err as Error).message;
		expect(msg).toContain("timed out");
		expect(msg).toContain("api_key=***");
		expect(msg).not.toContain("SECRET123");
	});

	test("http errors redact secrets", async () => {
		server.use(
			http.get("https://example.test/data", () =>
				HttpResponse.text("boom", { status: 500 }),
			),
		);
		const err = await getJson(
			"https://example.test/data?api_key=SECRET123&x=1",
			{
				redact: ["api_key"],
			},
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(HttpError);
		const msg = (err as HttpError).message;
		expect(msg).toContain("500");
		expect(msg).not.toContain("SECRET123");
		expect(msg).toContain("api_key=***");
	});
});
