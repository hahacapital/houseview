import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { SecEdgarNews } from "../src/connectors/news/sec-edgar.js";
import { defaultEventConnectors } from "../src/connectors/registry.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { isoUtc } from "../src/time.js";

const load = (n: string) =>
	JSON.parse(
		readFileSync(
			fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url)),
			"utf8",
		),
	);
const UA = "houseview-test test@example.invalid";
const FETCHED = isoUtc(
	DateTime.fromISO("2026-10-14T00:00:00Z", { zone: "utc" }),
);
const secrets = {
	get: (n: string) => {
		if (n !== "sec_user_agent") throw new Error("unexpected secret");
		return UA;
	},
};

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
	server.resetHandlers();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});
afterAll(() => server.close());

function mock() {
	const seen: { url: string; ua: string | null }[] = [];
	let tickerCalls = 0;
	server.use(
		http.get(
			"https://www.sec.gov/files/company_tickers.json",
			({ request }) => {
				tickerCalls++;
				seen.push({ url: request.url, ua: request.headers.get("user-agent") });
				return HttpResponse.json(load("sec_company_tickers.json"));
			},
		),
		http.get(
			"https://data.sec.gov/submissions/CIK0000200406.json",
			({ request }) => {
				seen.push({ url: request.url, ua: request.headers.get("user-agent") });
				return HttpResponse.json(load("sec_submissions_small.json"));
			},
		),
	);
	return { seen, tickerCalls: () => tickerCalls };
}

describe("SecEdgarNews", () => {
	test("emits only 8-K filings with formatted time, title and url", async () => {
		const m = mock();
		const c = new SecEdgarNews(["JNJ", "BTC"], secrets, {
			sleep: async () => {},
		});
		const { news } = c.normalize(await c.fetch("2026-01-01"), FETCHED);
		expect(news).toHaveLength(2);
		const a = news.find((n) => n.id === "sec:0000200406-26-000101");
		expect(a?.publishedAt).toBe("2026-10-13T12:12:35Z");
		expect(a?.availableAt).toBe("2026-10-13T12:12:35Z");
		expect(a?.title).toBe(
			"JNJ 8-K: Results of Operations and Financial Condition, Financial Statements and Exhibits",
		);
		expect(a?.summary).toBe("");
		expect(a?.symbols).toEqual(["JNJ"]);
		expect(a?.url).toBe(
			"https://www.sec.gov/Archives/edgar/data/200406/000020040626000101/jnj-8k.htm",
		);
		const b = news.find((n) => n.id === "sec:0000200406-26-000090");
		expect(b?.title).toBe(
			"JNJ 8-K: Departure of Directors or Certain Officers",
		);
		expect(m.seen.every((s) => s.ua === UA)).toBe(true);
		expect(m.seen).toHaveLength(2);
	});

	test("ticker map is fetched once per instance; since/until filter", async () => {
		const m = mock();
		const c = new SecEdgarNews(["JNJ"], secrets, { sleep: async () => {} });
		await c.fetch("2026-01-01");
		const rows = await c.fetch("2026-10-02", "2026-10-02");
		expect(m.tickerCalls()).toBe(1);
		expect(c.normalize(rows, FETCHED).news.map((n) => n.id)).toEqual([
			"sec:0000200406-26-000090",
		]);
	});

	test("spaces requests at least 150 ms apart", async () => {
		mock();
		let t = 1000;
		const sleeps: number[] = [];
		const c = new SecEdgarNews(["JNJ"], secrets, {
			nowMs: () => t,
			sleep: async (ms) => {
				sleeps.push(ms);
				t += ms;
			},
		});
		await c.fetch("2026-01-01");
		expect(sleeps).toEqual([150]);
	});
});

test("empty items gives a bare title; 8-K/A keeps its form", async () => {
	server.use(
		http.get("https://www.sec.gov/files/company_tickers.json", () =>
			HttpResponse.json(load("sec_company_tickers.json")),
		),
		http.get("https://data.sec.gov/submissions/CIK0000200406.json", () =>
			HttpResponse.json({
				filings: {
					recent: {
						accessionNumber: ["0000200406-26-000201", "0000200406-26-000202"],
						acceptanceDateTime: [
							"2026-10-13T12:00:00.000Z",
							"2026-10-12T12:00:00.000Z",
						],
						form: ["8-K", "8-K/A"],
						items: ["", "8.01"],
						primaryDocument: ["a.htm", "b.htm"],
					},
				},
			}),
		),
	);
	const c = new SecEdgarNews(["JNJ"], secrets, { sleep: async () => {} });
	const { news } = c.normalize(await c.fetch("2026-01-01"), FETCHED);
	expect(news.map((n) => n.title).sort()).toEqual([
		"JNJ 8-K",
		"JNJ 8-K/A: Other Events",
	]);
});

describe("defaultEventConnectors", () => {
	const syms = { equities: ["JNJ"], crypto: ["BTC"] };
	test("includes SEC when the user agent is configured", () => {
		vi.stubEnv("SEC_USER_AGENT", UA);
		const cs = defaultEventConnectors(syms, new EnvSecretProvider(), () =>
			DateTime.utc(),
		);
		expect(cs.map((c) => c.id)).toEqual([
			"yahoo_rss",
			"nasdaq_earnings",
			"sec_edgar",
		]);
	});
	test("skips SEC with a warning when missing", () => {
		vi.stubEnv("SEC_USER_AGENT", "");
		const w = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const cs = defaultEventConnectors(syms, new EnvSecretProvider(), () =>
			DateTime.utc(),
		);
		expect(cs.map((c) => c.id)).toEqual(["yahoo_rss", "nasdaq_earnings"]);
		expect(String(w.mock.calls[0]?.[0])).toContain("SEC_USER_AGENT");
	});
});
