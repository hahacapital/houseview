import type { NewsItem, PositionSnapshot } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type { EventConnector } from "../src/connectors/events.js";
import { fetchIntradayQuote } from "../src/connectors/market/yahoo.js";
import type { IntradayQuote } from "../src/jobs/registry.js";
import type { EventHit } from "../src/scheduler/events.js";
import type { AlertMessage } from "../src/scheduler/push.js";
import { isoUtc } from "../src/time.js";
import { resolveRef } from "../src/tools/refs.js";
import { schedulerEnv } from "./support/scheduler-env.js";

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const pos = (symbol: string, kind: "stock" | "crypto") => ({
	accountId: "acc",
	symbol,
	kind,
	units: new Decimal(2),
	price: new Decimal(100),
	costBasis: new Decimal(90),
	currency: "USD",
});

/** Prices served by the fake intraday quote, by Yahoo symbol. */
type Prices = Record<string, number>;

function env(
	o: {
		start?: string;
		prices?: Prices;
		news?: () => NewsItem[];
		runner?: boolean;
	} = {},
) {
	const fetched: string[] = [];
	const prices = o.prices ?? {};
	let e: ReturnType<typeof schedulerEnv>;
	const intraday = async (sym: string): Promise<IntradayQuote> => {
		fetched.push(sym);
		const price = prices[sym];
		if (price === undefined) throw new Error(`no quote for ${sym}`);
		return { symbol: sym, price, at: isoUtc(e.now()) };
	};
	const newsConnector = (): EventConnector[] => [
		{
			id: "fake-news",
			kind: "news",
			fetch: async () => o.news?.() ?? [],
			normalize: (rows, fetchedAt) => ({
				news: (rows as NewsItem[]).map((n) => ({ ...n, fetchedAt })),
				calendar: [],
			}),
			test: async () => ({ ok: true, detail: "" }),
		},
	];
	e = schedulerEnv({
		start: o.start ?? "2026-12-03T15:00:00Z", // Thu 10:00 ET
		files: { push: "event_alerts:\n  enabled: true\n  move_pct: 5\n" },
		...(o.runner ? { runner: true } : {}),
		scheduler: { intraday, sync: { eventConnectors: newsConnector } },
	});
	const snap: PositionSnapshot = {
		accountId: "acc",
		stateDate: "2026-12-02",
		asOf: "2026-12-02T21:00:00Z",
		positions: [pos("JPM", "stock"), pos("BTC", "crypto")],
		cash: null,
	};
	e.ctx.ledger.writeSnapshot("2026-12-02", [snap], "2026-12-02T22:00:00Z");
	const seed = (id: string, obsDate: string, value: number) => {
		e.ctx.series.upsertSeries({
			id,
			name: id,
			source: "t",
			unit: "USD",
			freq: "D",
			connectorHash: "",
			license: "",
		});
		e.ctx.series.addObservations([
			{
				seriesId: id,
				obsDate,
				availableAt: `${obsDate}T21:00:00Z`,
				value,
				vintage: "",
				fetchedAt: `${obsDate}T22:00:00Z`,
			},
		]);
	};
	for (const d of ["2026-11-25", "2026-12-02", "2026-12-04"])
		seed("yahoo:JPM:close_raw", d, 100);
	for (const d of ["2026-11-25", "2026-12-02", "2026-12-04"])
		seed("coinbase:BTC-USD:close", d, 90000);
	const scan = async () => {
		const r = await e.scheduler.runNow("event_scan", {});
		await e.scheduler.processInbox();
		return r;
	};
	return { e, fetched, prices, scan };
}

test("a 6% drop alerts once a day; turning up and dropping again is still one drop", async () => {
	const { e, prices, scan } = env({ prices: { JPM: 94, "BTC-USD": 90000 } });
	await scan();
	expect(e.push.sent.map((s) => s.key)).toEqual([
		"event:move:JPM:2026-12-03:down",
	]);
	await scan();
	prices.JPM = 106;
	await scan();
	prices.JPM = 93;
	await scan();
	expect(e.push.sent.map((s) => s.key)).toEqual([
		"event:move:JPM:2026-12-03:down",
		"event:move:JPM:2026-12-03:up",
	]);
	const m = e.push.sent[0]?.message as AlertMessage;
	expect(m.kind).toBe("event");
	expect(m.title).toBe("JPM 盘中跌 6%");
	expect(e.push.sent[0]?.o?.countsTowardCap).toBe(true);
	// Each number resolves: the intraday price, the previous close, and the formula.
	const [price, prev, pct] = m.refs;
	if (!price || !prev || !pct || !("ref" in price) || !("ref" in prev))
		throw new Error("refs");
	expect(resolveRef(e.ctx, price.ref)).toBe(94);
	expect(resolveRef(e.ctx, prev.ref)).toBe(100);
	expect(pct).toMatchObject({ formula: "(a / b - 1) * 100" });
	expect(pct.value).toBeCloseTo(-6);
});

test("intraday:JPM keeps each scan's price with the fetch instant as vintage", async () => {
	const { e, scan } = env({ prices: { JPM: 101, "BTC-USD": 90000 } });
	await scan();
	e.at("2026-12-03T15:15:00Z");
	await scan();
	const pts = e.ctx.series.query(["intraday:JPM"], "2026-12-03T16:00:00Z")[
		"intraday:JPM"
	];
	expect(pts?.map((p) => [p.obsDate, p.vintage, p.value])).toEqual([
		["2026-12-03", "2026-12-03T15:15:00Z", 101],
	]);
	// as_of the first scan, its own vintage is what was visible
	const first = e.ctx.series.query(["intraday:JPM"], "2026-12-03T15:00:00Z")[
		"intraday:JPM"
	];
	expect(first?.[0]?.vintage).toBe("2026-12-03T15:00:00Z");
	expect(e.push.sent).toEqual([]);
});

test("on a Saturday and on Thanksgiving only crypto is checked", async () => {
	for (const start of ["2026-12-05T15:00:00Z", "2026-11-26T15:00:00Z"]) {
		const { fetched, scan } = env({
			start,
			prices: { JPM: 50, "BTC-USD": 90000 },
		});
		await scan();
		expect(fetched).toEqual(["BTC-USD"]);
	}
	// Before the open on a trading day, too.
	const early = env({
		start: "2026-12-03T14:00:00Z", // 09:00 ET
		prices: { JPM: 50, "BTC-USD": 90000 },
	});
	await early.scan();
	expect(early.fetched).toEqual(["BTC-USD"]);
});

const news = (id: string, symbols: string[], at: string): NewsItem => ({
	id,
	source: "yahoo-rss",
	symbols,
	title: `${symbols.join(",")} headline ${id}`,
	summary: "",
	url: `https://example.com/${id}`,
	publishedAt: at,
	availableAt: at,
	fetchedAt: at,
});

test("news naming a holding alerts; news naming only other symbols does not", async () => {
	let batch: NewsItem[] = [];
	const { e, scan } = env({
		prices: { JPM: 100, "BTC-USD": 90000 },
		news: () => batch,
	});
	batch = [
		news("n1", ["JPM", "C"], "2026-12-03T14:50:00Z"),
		news("n2", ["XOM"], "2026-12-03T14:55:00Z"),
	];
	await scan();
	expect(e.push.sent.map((s) => s.key)).toEqual(["event:news:n1"]);
	const m = e.push.sent[0]?.message as AlertMessage;
	expect(m.body).toContain("JPM,C headline n1");
	const r = m.refs[0];
	expect(r && "ref" in r ? r.ref : "").toBe("news:n1");
	// Same news fetched again later: no second alert.
	e.at("2026-12-03T15:15:00Z");
	await scan();
	expect(e.push.sent).toHaveLength(1);
});

test("earnings today for a holding alerts on the first scan of the day", async () => {
	const { e, scan } = env({
		start: "2026-12-03T05:00:00Z", // 00:00 ET, before the open
		prices: { "BTC-USD": 90000 },
	});
	e.ctx.events.addCalendar([
		{
			id: "cal-jpm",
			source: "nasdaq",
			symbol: "JPM",
			kind: "earnings",
			eventDate: "2026-12-03",
			timeOfDay: "pre",
			fiscalPeriod: "Q4 2026",
			epsForecast: 4.37,
			availableAt: "2026-11-20T00:00:00Z",
			fetchedAt: "2026-11-20T00:00:00Z",
		},
	]);
	await scan();
	e.at("2026-12-03T05:15:00Z");
	await scan();
	expect(e.push.sent.map((s) => s.key)).toEqual([
		"event:earnings:JPM:2026-12-03",
	]);
	const m = e.push.sent[0]?.message as AlertMessage;
	expect(m.body).toContain("盘前");
	const r = m.refs[0];
	expect(r && "ref" in r ? resolveRef(e.ctx, r.ref) : null).toBe(4.37);
});

test("event alerts off: the scan does nothing", async () => {
	const { e, fetched } = env({ prices: { JPM: 50 } });
	e.writeConfig("push", "event_alerts:\n  enabled: false\n");
	const r = await e.scheduler.runNow("event_scan", {});
	expect(r.detail).toBe("事件提醒没开");
	expect(fetched).toEqual([]);
});

const hit = (k: string): EventHit => ({
	key: k,
	type: "move",
	symbol: "JPM",
	date: "2026-12-03",
	title: `JPM ${k}`,
	body: `body ${k}`,
	refs: [],
	prompt: `prompt ${k}`,
});

test("the 11th wake-up of the day becomes a fixed-format push", async () => {
	const { e } = env({ runner: true });
	for (let i = 1; i <= 11; i++)
		e.state.inboxPut("event", `move:S${i}:2026-12-03:down`, hit(`S${i}`));
	await e.scheduler.processInbox();
	const wakes = e.state.listJobs().filter((j) => j.kind === "event_wake");
	expect(wakes).toHaveLength(10);
	expect(wakes[0]?.payload).toMatchObject({
		trigger: "event",
		event: { prompt: "prompt S1" },
	});
	expect(e.push.sent.map((s) => s.key)).toEqual([
		"event:move:S11:2026-12-03:down",
	]);
	// Without a runner every hit is pushed in the fixed format.
	const { e: bare } = env();
	bare.state.inboxPut("event", "move:S1:2026-12-03:down", hit("S1"));
	await bare.scheduler.processInbox();
	expect(bare.state.listJobs()).toEqual([]);
	expect(bare.push.sent).toHaveLength(1);
});

test("fetchIntradayQuote reads the delayed price from the 15-minute chart", async () => {
	server.use(
		http.get(/\/v8\/finance\/chart\/JPM/, ({ request }) => {
			const u = new URL(request.url);
			expect(u.searchParams.get("interval")).toBe("15m");
			expect(u.searchParams.get("range")).toBe("1d");
			return HttpResponse.json({
				chart: {
					result: [
						{
							meta: {
								regularMarketPrice: 251.5,
								regularMarketTime: 1764775800,
							},
							timestamp: [1764774900],
							indicators: { quote: [{ close: [251] }] },
						},
					],
					error: null,
				},
			});
		}),
	);
	expect(await fetchIntradayQuote("JPM")).toEqual({
		symbol: "JPM",
		price: 251.5,
		at: isoUtc(
			(await import("luxon")).DateTime.fromSeconds(1764775800, { zone: "utc" }),
		),
	});
});
