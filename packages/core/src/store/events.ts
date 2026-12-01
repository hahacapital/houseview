import { readFileSync } from "node:fs";
import type {
	CalendarEvent,
	IsoDate,
	NewsItem,
	UtcString,
} from "@houseview/protocol";
import { zCalendarEvent, zIsoDate, zNewsItem, zUtc } from "@houseview/protocol";
import Database from "better-sqlite3";
import { findSql } from "./series.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS news (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  url TEXT NOT NULL,
  published_at TEXT NOT NULL,
  available_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS news_published ON news (published_at);
CREATE TABLE IF NOT EXISTS news_symbols (
  news_id TEXT NOT NULL,
  symbol TEXT NOT NULL,
  PRIMARY KEY (news_id, symbol)
);
CREATE INDEX IF NOT EXISTS news_symbols_symbol ON news_symbols (symbol);
CREATE TABLE IF NOT EXISTS calendar (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  symbol TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_date TEXT NOT NULL,
  time_of_day TEXT NOT NULL,
  fiscal_period TEXT NOT NULL DEFAULT '',
  eps_forecast REAL,
  available_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS calendar_symbol_available ON calendar (symbol, available_at);
CREATE INDEX IF NOT EXISTS calendar_partition
  ON calendar (source, symbol, kind, fiscal_period, available_at);
`;

/**
 * Earlier builds had UNIQUE (source, symbol, kind, fiscal_period, event_date),
 * which dropped later observations (time/eps updates, A->B->A date flips).
 * Rebuild such a table without it, keeping every row.
 */
const CALENDAR_MIGRATE = `
CREATE TABLE calendar_v2 (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  symbol TEXT NOT NULL,
  kind TEXT NOT NULL,
  event_date TEXT NOT NULL,
  time_of_day TEXT NOT NULL,
  fiscal_period TEXT NOT NULL DEFAULT '',
  eps_forecast REAL,
  available_at TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
INSERT INTO calendar_v2 SELECT id, source, symbol, kind, event_date, time_of_day,
  fiscal_period, eps_forecast, available_at, fetched_at FROM calendar;
DROP TABLE calendar;
ALTER TABLE calendar_v2 RENAME TO calendar;
`;

interface NewsRow {
	id: string;
	source: string;
	title: string;
	summary: string;
	url: string;
	published_at: string;
	available_at: string;
	fetched_at: string;
}

interface CalRow {
	id: string;
	source: string;
	symbol: string;
	kind: "earnings";
	event_date: string;
	time_of_day: CalendarEvent["timeOfDay"];
	fiscal_period: string;
	eps_forecast: number | null;
	available_at: string;
	fetched_at: string;
}

/** News and earnings calendar with point-in-time queries; shares series.sqlite. */
export class EventStore {
	private readonly db: Database.Database;
	private readonly newsSql: string;
	private readonly calendarSql: string;

	constructor(path: string) {
		this.newsSql = readFileSync(findSql("news_as_of.sql"), "utf8");
		this.calendarSql = readFileSync(findSql("calendar_as_of.sql"), "utf8");
		this.db = new Database(path);
		this.db.pragma("journal_mode = WAL");
		this.migrateCalendar();
		this.db.exec(SCHEMA);
	}

	private migrateCalendar(): void {
		const r = this.db
			.prepare(
				"SELECT sql FROM sqlite_master WHERE type='table' AND name='calendar'",
			)
			.get() as { sql: string } | undefined;
		if (r && /UNIQUE\s*\(\s*source/i.test(r.sql))
			this.db.transaction(() => this.db.exec(CALENDAR_MIGRATE))();
	}

	close(): void {
		this.db.close();
	}

	addNews(input: NewsItem[]): number {
		const items = input.map((n) => zNewsItem.parse(n));
		for (const n of items) {
			// biome-ignore lint/complexity/useMathMinMax: ISO timestamp strings compare lexically
			const want = n.publishedAt < n.fetchedAt ? n.publishedAt : n.fetchedAt;
			if (n.availableAt !== want) {
				throw new Error(
					`news ${n.id}: availableAt must equal min(publishedAt, fetchedAt)`,
				);
			}
		}
		const ins = this.db.prepare(
			`INSERT OR IGNORE INTO news
			   (id, source, title, summary, url, published_at, available_at, fetched_at)
			 VALUES (@id, @source, @title, @summary, @url, @publishedAt, @availableAt, @fetchedAt)`,
		);
		const insSym = this.db.prepare(
			"INSERT OR IGNORE INTO news_symbols (news_id, symbol) VALUES (?, ?)",
		);
		return this.db.transaction((rows: NewsItem[]) => {
			let n = 0;
			for (const it of rows) {
				const { symbols, ...rest } = it;
				if (ins.run(rest).changes === 0) continue;
				n++;
				for (const s of symbols) insSym.run(it.id, s);
			}
			return n;
		})(items);
	}

	private hydrateNews(ids: string[]): NewsItem[] {
		const get = this.db.prepare("SELECT * FROM news WHERE id = ?");
		const syms = this.db.prepare(
			"SELECT symbol FROM news_symbols WHERE news_id = ? ORDER BY rowid",
		);
		const out: NewsItem[] = [];
		for (const id of ids) {
			const r = get.get(id) as NewsRow | undefined;
			if (!r) continue;
			out.push({
				id: r.id,
				source: r.source,
				symbols: (syms.all(id) as { symbol: string }[]).map((x) => x.symbol),
				title: r.title,
				summary: r.summary,
				url: r.url,
				publishedAt: r.published_at,
				availableAt: r.available_at,
				fetchedAt: r.fetched_at,
			});
		}
		return out;
	}

	queryNews(q: {
		symbols?: string[];
		since: UtcString;
		until?: UtcString;
		asOf: UtcString;
		limit: number;
	}): NewsItem[] {
		if (!Number.isInteger(q.limit) || q.limit < 1) {
			throw new Error("limit must be a positive integer");
		}
		zUtc.parse(q.since);
		zUtc.parse(q.asOf);
		if (q.until !== undefined) zUtc.parse(q.until);
		const ids = this.db.prepare(this.newsSql).all({
			symbols: q.symbols ? JSON.stringify(q.symbols) : null,
			since: q.since,
			until: q.until ?? null,
			as_of: q.asOf,
			limit: q.limit,
		}) as { id: string }[];
		return this.hydrateNews(ids.map((r) => r.id));
	}

	getNews(id: string): NewsItem | null {
		return this.hydrateNews([id])[0] ?? null;
	}

	/**
	 * Stores each event as a new version unless it repeats the version visible
	 * at its availableAt for the same partition (source, symbol, kind and
	 * fiscal period, or event date when the period is unknown). A changed
	 * date, time of day or EPS forecast always inserts, so A->B->A is kept.
	 * Returns the number of rows inserted.
	 */
	addCalendar(input: CalendarEvent[]): number {
		const evs = input.map((e) => zCalendarEvent.parse(e));
		const prev = this.db.prepare(
			`SELECT event_date, time_of_day, eps_forecast FROM calendar
			 WHERE source = @source AND symbol = @symbol AND kind = @kind
			   AND fiscal_period = @fiscalPeriod
			   AND (@fiscalPeriod <> '' OR event_date = @eventDate)
			   AND available_at <= @availableAt
			 ORDER BY available_at DESC, fetched_at DESC, id DESC
			 LIMIT 1`,
		);
		const stmt = this.db.prepare(
			`INSERT OR IGNORE INTO calendar
			   (id, source, symbol, kind, event_date, time_of_day, fiscal_period,
			    eps_forecast, available_at, fetched_at)
			 VALUES (@id, @source, @symbol, @kind, @eventDate, @timeOfDay, @fiscalPeriod,
			    @epsForecast, @availableAt, @fetchedAt)`,
		);
		return this.db.transaction((rows: CalendarEvent[]) => {
			let n = 0;
			for (const e of rows) {
				const row = { ...e, fiscalPeriod: e.fiscalPeriod ?? "" };
				const p = prev.get(row) as
					| Pick<CalRow, "event_date" | "time_of_day" | "eps_forecast">
					| undefined;
				if (
					p &&
					p.event_date === e.eventDate &&
					p.time_of_day === e.timeOfDay &&
					p.eps_forecast === e.epsForecast
				)
					continue;
				n += stmt.run(row).changes;
			}
			return n;
		})(evs);
	}

	private toEvent(r: CalRow): CalendarEvent {
		return {
			id: r.id,
			source: r.source,
			symbol: r.symbol,
			kind: r.kind,
			eventDate: r.event_date,
			timeOfDay: r.time_of_day,
			fiscalPeriod: r.fiscal_period === "" ? null : r.fiscal_period,
			epsForecast: r.eps_forecast,
			availableAt: r.available_at,
			fetchedAt: r.fetched_at,
		};
	}

	queryCalendar(q: {
		symbols?: string[];
		start: IsoDate;
		end: IsoDate;
		asOf: UtcString;
	}): CalendarEvent[] {
		zIsoDate.parse(q.start);
		zIsoDate.parse(q.end);
		zUtc.parse(q.asOf);
		const ids = this.db.prepare(this.calendarSql).all({
			symbols: q.symbols ? JSON.stringify(q.symbols) : null,
			start: q.start,
			end: q.end,
			as_of: q.asOf,
		}) as { id: string }[];
		const get = this.db.prepare("SELECT * FROM calendar WHERE id = ?");
		return ids.map((r) => this.toEvent(get.get(r.id) as CalRow));
	}

	getCalendar(id: string): CalendarEvent | null {
		const r = this.db.prepare("SELECT * FROM calendar WHERE id = ?").get(id) as
			| CalRow
			| undefined;
		return r ? this.toEvent(r) : null;
	}
}
