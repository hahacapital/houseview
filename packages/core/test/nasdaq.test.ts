import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { PartialFetchError } from "../src/connectors/base.js";
import { NasdaqEarnings, parseEps } from "../src/connectors/calendar/nasdaq.js";
import { runEventConnector } from "../src/connectors/events.js";
import { EventStore } from "../src/store/events.js";

const fx = (n: string) =>
	JSON.parse(
		readFileSync(
			fileURLToPath(new URL(`./fixtures/${n}`, import.meta.url)),
			"utf8",
		),
	);
const small = fx("nasdaq_earnings_small.json");
const empty = fx("nasdaq_earnings_empty.json");
const FAST = { sleep: async () => {} };
const FETCHED = "2026-10-14T00:00:00Z";

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("NasdaqEarnings", () => {
	test("parseEps", () => {
		expect(parseEps("$2.41")).toBe(2.41);
		expect(parseEps("($0.12)")).toBe(-0.12);
		expect(parseEps("")).toBeNull();
		for (const x of ["N/A", "-", "--", "$", "()"])
			expect(parseEps(x)).toBeNull();
		expect(parseEps("-$0.12")).toBe(-0.12);
		expect(parseEps("$-0.12")).toBe(-0.12);
		expect(parseEps(" - $0.12 ")).toBe(-0.12);
		expect(parseEps("(0.12)")).toBe(-0.12);
		expect(parseEps("$1,234.50")).toBe(1234.5);
		for (const x of [
			"1-2",
			"0.12-",
			"1.2.3",
			"0.12abc",
			"$0.12 est",
			"(0.12",
			"0.12)",
			"--0.12",
			"-$-0.12",
			"$0.1e3",
		])
			expect(parseEps(x), x).toBeNull();
	});

	test("parses 3 rows: time of day, eps, fiscal period, id", async () => {
		server.use(http.get(/earnings/, () => HttpResponse.json(small)));
		const c = new NasdaqEarnings(["JNJ", "KO", "PG"], FAST);
		const { calendar } = c.normalize(
			await c.fetch("2026-10-14", "2026-10-14"),
			FETCHED,
		);
		expect(calendar).toHaveLength(3);
		const by = Object.fromEntries(calendar.map((e) => [e.symbol, e]));
		expect(by.JNJ).toMatchObject({
			id: `nasdaq:JNJ:Sep/2026:2026-10-14:${FETCHED.replace(/[-:]/g, "")}`,
			timeOfDay: "pre",
			epsForecast: 2.41,
			fiscalPeriod: "Sep/2026",
			availableAt: FETCHED,
		});
		expect(by.KO).toMatchObject({ timeOfDay: "post", epsForecast: -0.12 });
		expect(by.PG).toMatchObject({
			timeOfDay: "unknown",
			epsForecast: null,
			fiscalPeriod: null,
		});
	});

	test("keeps only watched symbols; skips weekends; rows:null is an empty day", async () => {
		const dates: string[] = [];
		server.use(
			http.get(/earnings/, ({ request }) => {
				const d = new URL(request.url).searchParams.get("date") ?? "";
				dates.push(d);
				return HttpResponse.json(d === "2026-10-12" ? empty : small);
			}),
		);
		const c = new NasdaqEarnings(["JNJ"], FAST);
		// Fri 10-09 .. Tue 10-13: Sat/Sun skipped
		const rows = await c.fetch("2026-10-09", "2026-10-13");
		expect(dates).toEqual(["2026-10-09", "2026-10-12", "2026-10-13"]);
		expect(rows).toHaveLength(2);
	});

	test("data: null is an empty day", async () => {
		server.use(http.get(/earnings/, () => HttpResponse.json({ data: null })));
		expect(
			await new NasdaqEarnings(["JNJ"], FAST).fetch("2026-10-14", "2026-10-14"),
		).toEqual([]);
	});

	test("rejects ranges over 92 days", async () => {
		const c = new NasdaqEarnings(["JNJ"], FAST);
		await expect(c.fetch("2026-01-01", "2026-04-04")).rejects.toThrow(
			/92 days/,
		);
		server.use(http.get(/earnings/, () => HttpResponse.json(empty)));
		await expect(c.fetch("2026-01-01", "2026-04-03")).resolves.toEqual([]);
	});

	test("spaces requests at least 250 ms apart", async () => {
		server.use(http.get(/earnings/, () => HttpResponse.json(empty)));
		const waits: number[] = [];
		let t = 1000;
		const c = new NasdaqEarnings(["JNJ"], {
			sleep: async (ms) => {
				waits.push(ms);
				t += ms;
			},
			nowMs: () => t,
		});
		await c.fetch("2026-10-12", "2026-10-14");
		expect(waits).toEqual([250, 250]);
	});

	test("a failing day yields a PartialFetchError with the good rows", async () => {
		server.use(
			http.get(/earnings/, ({ request }) =>
				new URL(request.url).searchParams.get("date") === "2026-10-13"
					? new HttpResponse(null, { status: 500 })
					: HttpResponse.json(small),
			),
		);
		const c = new NasdaqEarnings(["JNJ"], FAST);
		const e = await c.fetch("2026-10-12", "2026-10-13").catch((x) => x);
		expect(e).toBeInstanceOf(PartialFetchError);
		expect(e.rows).toHaveLength(1);
		expect(e.message).toContain("2026-10-13");
	});

	test("revised date: both rows stored, as-of sees only what was known", async () => {
		const store = new EventStore(
			join(mkdtempSync(join(tmpdir(), "hv-nq-")), "s.sqlite"),
		);
		try {
			const c = new NasdaqEarnings(["JNJ"], FAST);
			const jnj = {
				data: { rows: [small.data.rows[0]] },
			};
			server.use(http.get(/earnings/, () => HttpResponse.json(jnj)));
			const t1 = DateTime.fromISO("2026-10-01T12:00:00Z", { zone: "utc" });
			const t2 = DateTime.fromISO("2026-10-05T12:00:00Z", { zone: "utc" });
			await runEventConnector(c, store, "2026-10-14", "2026-10-14", t1);
			await runEventConnector(c, store, "2026-10-16", "2026-10-16", t2);
			const q = (asOf: string) =>
				store
					.queryCalendar({
						symbols: ["JNJ"],
						start: "2026-10-01",
						end: "2026-10-31",
						asOf: asOf as never,
					})
					.map((e) => e.eventDate);
			expect(q("2026-10-03T00:00:00Z")).toEqual(["2026-10-14"]);
			expect(q("2026-10-06T00:00:00Z")).toEqual(["2026-10-16"]);
			expect(
				store.getCalendar("nasdaq:JNJ:Sep/2026:2026-10-14:20261001T120000Z"),
			).not.toBeNull();
			expect(
				store.getCalendar("nasdaq:JNJ:Sep/2026:2026-10-16:20261005T120000Z"),
			).not.toBeNull();
			// Back to the first date: a new version, visible from t3 on.
			const t3 = DateTime.fromISO("2026-10-08T12:00:00Z", { zone: "utc" });
			await runEventConnector(c, store, "2026-10-14", "2026-10-14", t3);
			expect(q("2026-10-06T00:00:00Z")).toEqual(["2026-10-16"]);
			expect(q("2026-10-09T00:00:00Z")).toEqual(["2026-10-14"]);
			const [v3] = store.queryCalendar({
				symbols: ["JNJ"],
				start: "2026-10-01",
				end: "2026-10-31",
				asOf: "2026-10-09T00:00:00Z",
			});
			expect(v3?.id).toBe("nasdaq:JNJ:Sep/2026:2026-10-14:20261008T120000Z");
			expect(v3?.availableAt).toBe("2026-10-08T12:00:00Z");
			// Same content seen again later: no new version.
			const t4 = DateTime.fromISO("2026-10-09T12:00:00Z", { zone: "utc" });
			await runEventConnector(c, store, "2026-10-14", "2026-10-14", t4);
			expect(
				store.getCalendar("nasdaq:JNJ:Sep/2026:2026-10-14:20261009T120000Z"),
			).toBeNull();
		} finally {
			store.close();
		}
	});
});
