import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CalendarEvent, NewsItem } from "@houseview/protocol";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import { EventStore } from "../src/store/events.js";
import { SqliteSeriesStore } from "../src/store/series.js";

const load = <T>(f: string): T[] =>
	JSON.parse(
		readFileSync(
			fileURLToPath(
				new URL(`../../../dataengine/tests/conformance/${f}`, import.meta.url),
			),
			"utf8",
		),
	);

interface NewsCase {
	name: string;
	rows: NewsItem[];
	query: {
		symbols: string[] | null;
		since: string;
		until?: string;
		asOf: string;
		limit: number;
	};
	expect: string[];
}
interface CalCase {
	name: string;
	rows: CalendarEvent[];
	query: {
		symbols: string[] | null;
		start: string;
		end: string;
		asOf: string;
	};
	expect: string[];
}
const newsCases = load<NewsCase>("news_as_of.json");
const calCases = load<CalCase>("calendar_as_of.json");

const news = (over: Partial<NewsItem> = {}): NewsItem => ({
	id: "n1",
	source: "t",
	symbols: ["AAPL", "MSFT"],
	title: "T",
	summary: "S",
	url: "https://example.com/n1",
	publishedAt: "2024-03-01T10:00:00Z",
	availableAt: "2024-03-01T10:00:00Z",
	fetchedAt: "2024-03-01T10:00:00Z",
	...over,
});
const cal = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
	id: "c1",
	source: "t",
	symbol: "AAPL",
	kind: "earnings",
	eventDate: "2024-05-02",
	timeOfDay: "pre",
	fiscalPeriod: null,
	epsForecast: 1.5,
	availableAt: "2024-04-01T00:00:00Z",
	fetchedAt: "2024-04-01T00:00:00Z",
	...over,
});

describe("news conformance", () => {
	test("has enough cases", () => {
		expect(newsCases.length).toBeGreaterThanOrEqual(3);
	});
	test.each(newsCases)("$name", ({ rows, query, expect: want }) => {
		const s = new EventStore(":memory:");
		s.addNews(rows);
		const got = s.queryNews({
			...query,
			symbols: query.symbols ?? undefined,
		});
		expect(got.map((n) => n.id)).toEqual(want);
	});
});

describe("calendar conformance", () => {
	test("has enough cases", () => {
		expect(calCases.length).toBeGreaterThanOrEqual(3);
	});
	test.each(calCases)("$name", ({ rows, query, expect: want }) => {
		const s = new EventStore(":memory:");
		s.addCalendar(rows);
		const got = s.queryCalendar({
			...query,
			symbols: query.symbols ?? undefined,
		});
		expect(got.map((c) => c.id)).toEqual(want);
	});
});

describe("EventStore", () => {
	test("addNews dedupes by id", () => {
		const s = new EventStore(":memory:");
		expect(s.addNews([news(), news({ id: "n2" })])).toBe(2);
		expect(s.addNews([news(), news({ id: "n2" })])).toBe(0);
	});
	test("queryNews returns all symbols, not only matched", () => {
		const s = new EventStore(":memory:");
		s.addNews([news()]);
		const [got] = s.queryNews({
			symbols: ["MSFT"],
			since: "2024-01-01T00:00:00Z",
			asOf: "2024-12-01T00:00:00Z",
			limit: 5,
		});
		expect(got).toEqual(news());
		expect(s.getNews("n1")).toEqual(news());
		expect(s.getNews("nope")).toBeNull();
	});
	test("addCalendar skips duplicate keys including NULL period", () => {
		const s = new EventStore(":memory:");
		expect(s.addCalendar([cal()])).toBe(1);
		expect(s.addCalendar([cal({ id: "c2" })])).toBe(0);
		expect(s.addCalendar([cal({ id: "c3", fiscalPeriod: "2024Q1" })])).toBe(1);
		expect(s.addCalendar([cal({ id: "c4", fiscalPeriod: "2024Q1" })])).toBe(0);
		expect(s.getCalendar("c1")).toEqual(cal());
		expect(s.getCalendar("c3")?.fiscalPeriod).toBe("2024Q1");
		expect(s.getCalendar("c2")).toBeNull();
	});
	test("addCalendar stores a new version when time, eps or date changes", () => {
		const s = new EventStore(":memory:");
		const t = (d: string) => `2024-04-0${d}T00:00:00Z`;
		const v = (id: string, at: string, over: Partial<CalendarEvent> = {}) =>
			cal({
				id,
				fiscalPeriod: "2024Q1",
				timeOfDay: "unknown",
				availableAt: at,
				fetchedAt: at,
				...over,
			});
		expect(s.addCalendar([v("a", t("1"))])).toBe(1);
		expect(s.addCalendar([v("same", t("2"))])).toBe(0);
		expect(s.addCalendar([v("post", t("3"), { timeOfDay: "post" })])).toBe(1);
		expect(
			s.addCalendar([
				v("eps", t("4"), { timeOfDay: "post", epsForecast: 1.6 }),
			]),
		).toBe(1);
		expect(
			s.addCalendar([
				v("moved", t("5"), {
					timeOfDay: "post",
					epsForecast: 1.6,
					eventDate: "2024-05-09",
				}),
			]),
		).toBe(1);
		expect(
			s.addCalendar([
				v("back", t("6"), { timeOfDay: "post", epsForecast: 1.6 }),
			]),
		).toBe(1);
		const at = (asOf: string) =>
			s
				.queryCalendar({ start: "2024-05-01", end: "2024-05-31", asOf })
				.map((e) => e.id);
		expect(at(t("2"))).toEqual(["a"]);
		expect(at(t("3"))).toEqual(["post"]);
		expect(at(t("4"))).toEqual(["eps"]);
		expect(at(t("5"))).toEqual(["moved"]);
		expect(at(t("6"))).toEqual(["back"]);
		expect(s.getCalendar("back")?.availableAt).toBe(t("6"));
	});
	test("addCalendar migrates the old UNIQUE-per-date table", () => {
		const path = join(mkdtempSync(join(tmpdir(), "hv-")), "s.db");
		const old = new Database(path);
		old.exec(`CREATE TABLE calendar (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, symbol TEXT NOT NULL, kind TEXT NOT NULL,
  event_date TEXT NOT NULL, time_of_day TEXT NOT NULL, fiscal_period TEXT NOT NULL DEFAULT '',
  eps_forecast REAL, available_at TEXT NOT NULL, fetched_at TEXT NOT NULL,
  UNIQUE (source, symbol, kind, fiscal_period, event_date))`);
		old.close();
		const s = new EventStore(path);
		expect(s.addCalendar([cal()])).toBe(1);
		expect(
			s.addCalendar([
				cal({
					id: "c2",
					timeOfDay: "post",
					availableAt: "2024-04-02T00:00:00Z",
					fetchedAt: "2024-04-02T00:00:00Z",
				}),
			]),
		).toBe(1);
		expect(s.getCalendar("c1")).toEqual(cal());
		s.close();
	});
	test("shares a file with SqliteSeriesStore", () => {
		const path = join(mkdtempSync(join(tmpdir(), "hv-")), "s.db");
		const a = new SqliteSeriesStore(path);
		const b = new EventStore(path);
		b.addNews([news()]);
		expect(a.search("x")).toEqual([]);
		expect(b.getNews("n1")?.id).toBe("n1");
		a.close();
		b.close();
	});
	test("addNews rejects availableAt != min(publishedAt, fetchedAt)", () => {
		const s = new EventStore(":memory:");
		expect(() =>
			s.addNews([
				news({
					fetchedAt: "2024-03-02T00:00:00Z",
					availableAt: "2024-03-02T00:00:00Z",
				}),
			]),
		).toThrow(/availableAt/);
		expect(s.addNews([news({ fetchedAt: "2024-03-02T00:00:00Z" })])).toBe(1);
	});
	test("queryNews validates limit", () => {
		const s = new EventStore(":memory:");
		for (const limit of [0, -1, 1.5, Number.NaN]) {
			expect(() =>
				s.queryNews({
					since: "2024-01-01T00:00:00Z",
					asOf: "2024-12-01T00:00:00Z",
					limit,
				}),
			).toThrow(/limit/);
		}
	});
	test("rejects non-canonical timestamps", () => {
		const s = new EventStore(":memory:");
		expect(() => s.addNews([news({ availableAt: "2024-03-01" })])).toThrow();
		expect(() =>
			s.queryNews({
				since: "x",
				asOf: "2024-12-01T00:00:00Z",
				limit: 1,
			}),
		).toThrow();
	});
});
