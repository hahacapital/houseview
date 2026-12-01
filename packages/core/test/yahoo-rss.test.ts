import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { PartialFetchError } from "../src/connectors/base.js";
import {
	type EventConnector,
	runEventConnector,
} from "../src/connectors/events.js";
import { YahooRssNews } from "../src/connectors/news/yahoo-rss.js";
import { EventStore } from "../src/store/events.js";
import { isoUtc } from "../src/time.js";

const xml = readFileSync(
	fileURLToPath(new URL("./fixtures/yahoo_rss_jnj.xml", import.meta.url)),
	"utf8",
);
const NOW = DateTime.fromISO("2026-10-14T00:00:00Z", { zone: "utc" });
const FETCHED = isoUtc(NOW);

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const rss = (body: string) =>
	new HttpResponse(body, {
		headers: { "content-type": "application/rss+xml" },
	});

describe("YahooRssNews", () => {
	test("parses 3 items, strips HTML, decodes entities, clamps future pubDate", async () => {
		server.use(http.get(/headline/, () => rss(xml)));
		const c = new YahooRssNews(["JNJ"]);
		const { news } = c.normalize(await c.fetch("2026-01-01"), FETCHED);
		expect(news).toHaveLength(3);
		const byId = Object.fromEntries(news.map((n) => [n.id, n]));
		expect(byId["yahoo:guid-amp-001"]?.title).toBe(
			"J&J raises outlook & guidance",
		);
		expect(byId["yahoo:guid-amp-001"]?.publishedAt).toBe(
			"2026-10-12T14:30:00Z",
		);
		expect(byId["yahoo:guid-html-002"]?.summary).toBe(
			"A court issued a ruling on talc claims.",
		);
		expect(byId["yahoo:guid-html-002"]?.publishedAt).toBe(
			"2026-10-13T09:00:00Z",
		);
		const fut = byId["yahoo:guid-future-003"];
		expect(fut?.availableAt).toBe(FETCHED);
		expect(byId["yahoo:guid-amp-001"]?.availableAt).toBe(
			"2026-10-12T14:30:00Z",
		);
		expect(news.every((n) => n.source === "yahoo_rss")).toBe(true);
	});

	test("same guid in two feeds merges symbols; crypto uses -USD in URL, stored as BTC", async () => {
		const urls: string[] = [];
		server.use(
			http.get(/headline/, ({ request }) => {
				urls.push(new URL(request.url).searchParams.get("s") ?? "");
				return rss(xml);
			}),
		);
		const c = new YahooRssNews(["JNJ", "PG", "BTC"], ["BTC"]);
		const { news } = c.normalize(await c.fetch("2026-01-01"), FETCHED);
		expect(urls.sort()).toEqual(["BTC-USD", "JNJ", "PG"]);
		expect(news).toHaveLength(3);
		expect(news[0]?.symbols).toEqual(["BTC", "JNJ", "PG"]);
	});

	test("filters by since/until on publishedAt", async () => {
		server.use(http.get(/headline/, () => rss(xml)));
		const c = new YahooRssNews(["JNJ"]);
		const rows = await c.fetch("2026-10-13", "2026-10-13");
		const { news } = c.normalize(rows, FETCHED);
		expect(news.map((n) => n.id)).toEqual(["yahoo:guid-html-002"]);
	});

	test("a failing symbol raises PartialFetchError holding the good rows", async () => {
		server.use(
			http.get(/headline/, ({ request }) =>
				new URL(request.url).searchParams.get("s") === "PG"
					? new HttpResponse(null, { status: 500 })
					: rss(xml),
			),
		);
		const c = new YahooRssNews(["JNJ", "PG"]);
		const err = await c.fetch("2026-01-01").catch((e) => e);
		expect(err).toBeInstanceOf(PartialFetchError);
		expect((err as PartialFetchError).rows.length).toBeGreaterThan(0);
		expect(
			c.normalize((err as PartialFetchError).rows, FETCHED).news,
		).toHaveLength(3);
	});

	test("runEventConnector stores news available at now and drops later ones", async () => {
		server.use(http.get(/headline/, () => rss(xml)));
		const store = new EventStore(":memory:");
		const r = await runEventConnector(
			new YahooRssNews(["JNJ"]),
			store,
			"2026-01-01",
			undefined,
			NOW,
		);
		expect(r).toEqual({ news: 3, calendar: 0 });
	});

	test("runEventConnector stores partial rows then rethrows", async () => {
		server.use(
			http.get(/headline/, ({ request }) =>
				new URL(request.url).searchParams.get("s") === "PG"
					? new HttpResponse(null, { status: 500 })
					: rss(xml),
			),
		);
		const store = new EventStore(":memory:");
		const err = await runEventConnector(
			new YahooRssNews(["JNJ", "PG"]),
			store,
			"2026-01-01",
			undefined,
			NOW,
		).catch((e) => e);
		expect(err).toBeInstanceOf(PartialFetchError);
		expect((err as PartialFetchError).added).toBe(3);
	});

	test("cryptoSymbols controls the -USD feed symbol and stored symbol", async () => {
		const urls: string[] = [];
		server.use(
			http.get(/headline/, ({ request }) => {
				urls.push(new URL(request.url).searchParams.get("s") ?? "");
				return rss(xml);
			}),
		);
		const c = new YahooRssNews(["SOL", "BTC"], ["SOL"]);
		const { news } = c.normalize(await c.fetch("2026-01-01"), FETCHED);
		expect(urls.sort()).toEqual(["BTC", "SOL-USD"]);
		expect(news[0]?.symbols).toEqual(["BTC", "SOL"]);
	});

	test("a 200 response that is not RSS counts as that symbol failing", async () => {
		server.use(
			http.get(/headline/, ({ request }) =>
				new URL(request.url).searchParams.get("s") === "PG"
					? rss("<html><body>nope</body></html>")
					: rss(xml),
			),
		);
		const err = await new YahooRssNews(["JNJ", "PG"])
			.fetch("2026-01-01")
			.catch((e) => e);
		expect(err).toBeInstanceOf(PartialFetchError);
		expect((err as PartialFetchError).rows.length).toBe(3);
	});

	test("numeric guid stays a string", async () => {
		server.use(
			http.get(/headline/, () =>
				rss(
					"<rss><channel><item><title>123</title><link>u</link><description>d</description><pubDate>Mon, 12 Oct 2026 14:30:00 +0000</pubDate><guid>0042</guid></item></channel></rss>",
				),
			),
		);
		const c = new YahooRssNews(["JNJ"]);
		const { news } = c.normalize(await c.fetch("2026-01-01"), FETCHED);
		expect(news[0]?.id).toBe("yahoo:0042");
		expect(news[0]?.title).toBe("123");
	});

	test("runEventConnector drops items with availableAt after now", async () => {
		const later = "2026-12-01T00:00:00Z";
		const stub: EventConnector = {
			id: "stub",
			kind: "news",
			fetch: async () => [],
			normalize: () => ({
				news: [
					{
						id: "stub:1",
						source: "stub",
						symbols: ["JNJ"],
						title: "t",
						summary: "",
						url: "u",
						publishedAt: later,
						availableAt: later,
						fetchedAt: later,
					},
				],
				calendar: [],
			}),
			test: async () => ({ ok: true, detail: "" }),
		};
		const r = await runEventConnector(
			stub,
			new EventStore(":memory:"),
			"2026-01-01",
			undefined,
			NOW,
		);
		expect(r).toEqual({ news: 0, calendar: 0 });
	});
	test("long guids are hashed; comparison signs survive stripping", async () => {
		const g200 = "g".repeat(200);
		const g201 = "h".repeat(201);
		const itemXml = (guid: string, title: string) =>
			`<item><title>${title}</title><description>&lt;p&gt;x&lt;/p&gt;</description><link>https://x.test/a</link><guid>${guid}</guid><pubDate>Mon, 12 Oct 2026 14:30:00 GMT</pubDate></item>`;
		server.use(
			http.get(/headline/, () =>
				rss(
					`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${itemXml(g200, "a")}${itemXml(g201, "Revenue &lt; $5B but margin &gt; 10%")}</channel></rss>`,
				),
			),
		);
		const c = new YahooRssNews(["JNJ"]);
		const { news } = c.normalize(await c.fetch("2026-01-01"), FETCHED);
		const ids = news.map((n) => n.id);
		expect(ids).toContain(`yahoo:${g200}`);
		const hashed = news.find((n) => n.id.startsWith("yahoo:sha256:"));
		expect(hashed?.id).toMatch(/^yahoo:sha256:[0-9a-f]{16}$/);
		expect(hashed?.title).toBe("Revenue < $5B but margin > 10%");
		expect(hashed?.summary).toBe("x");
		// stable across runs
		expect(
			c.normalize(await c.fetch("2026-01-01"), FETCHED).news.map((n) => n.id),
		).toEqual(ids);
	});
});
