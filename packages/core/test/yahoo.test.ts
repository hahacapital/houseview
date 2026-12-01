import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { runConnector } from "../src/connectors/base.js";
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
		expect(q(store, "yahoo:WMT:close_raw")).toHaveLength(2);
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

	test("test() reports ok on happy path", async () => {
		setup();
		const r = await new YahooDaily(["WMT"], () => NOW).test();
		expect(r.ok).toBe(true);
	});
});

describe("getJson", () => {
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
