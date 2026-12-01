import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import type { FixtureNews, Manifest, UtcString } from "@houseview/protocol";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { MockSnapTradeClient } from "./connectors/mock-snaptrade/client.js";
import { generate } from "./connectors/mock-snaptrade/generator.js";
import { SeriesPriceSource } from "./connectors/mock-snaptrade/prices.js";
import {
	parseScript,
	type ScenarioScript,
} from "./connectors/mock-snaptrade/script.js";
import { runDailyReconcile } from "./ledger/reconcile.js";
import { syncBrokerage } from "./ledger/sync.js";
import { ensureLayout } from "./paths.js";
import { EventStore } from "./store/events.js";
import { Ledger } from "./store/ledger.js";
import { SqliteSeriesStore } from "./store/series.js";
import { addDays, atEt, etDate, isoUtc, parseUtc, stateDate } from "./time.js";

const sha256 = (b: Buffer): string =>
	createHash("sha256").update(b).digest("hex");

function listFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push(p);
		}
	};
	walk(root);
	return out.sort();
}

function readScenario(file: string): {
	script: ScenarioScript;
	sha: string;
} {
	let bytes: Buffer;
	try {
		bytes = readFileSync(file);
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		throw new Error(`cannot read scenario ${file}: ${why}`);
	}
	return { script: parseScript(bytes.toString("utf8")), sha: sha256(bytes) };
}

/**
 * Opens the source series store read-only (it must already exist) and checks
 * it has the tables the copy reads. Throws a message naming the file.
 */
function openSource(seriesHome: string): Database.Database {
	const path = join(seriesHome, "series", "series.sqlite");
	if (!existsSync(path)) {
		throw new Error(`no series store at ${path}; run: houseview series fetch`);
	}
	const src = new Database(path, { readonly: true, fileMustExist: true });
	try {
		const tables = new Set(
			(
				src
					.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
					.all() as { name: string }[]
			).map((r) => r.name),
		);
		for (const t of ["series", "observations"]) {
			if (!tables.has(t)) throw new Error(`missing table ${t}`);
		}
	} catch (e) {
		src.close();
		const why = e instanceof Error ? e.message : String(e);
		throw new Error(`unusable series store ${path}: ${why}`);
	}
	return src;
}

/** Copies series metadata and the rows available at `asOf`; returns the series count. */
function copySeries(
	src: Database.Database,
	dbPath: string,
	asOf: UtcString,
): number {
	new SqliteSeriesStore(dbPath).close(); // creates the schema
	const db = new Database(dbPath);
	try {
		const putSeries = db.prepare(
			`INSERT INTO series
			   (id, name, source, unit, freq, release_lag, connector_hash, license)
			 VALUES (@id, @name, @source, @unit, @freq, @release_lag, @connector_hash, @license)`,
		);
		const putObs = db.prepare(
			`INSERT INTO observations
			   (series_id, obs_date, available_at, value, vintage, fetched_at)
			 VALUES (@series_id, @obs_date, @available_at, @value, @vintage, @fetched_at)`,
		);
		db.transaction(() => {
			for (const r of src
				.prepare(
					`SELECT id, name, source, unit, freq, release_lag, connector_hash, license
					 FROM series`,
				)
				.iterate())
				putSeries.run(r);
			for (const r of src
				.prepare(
					`SELECT series_id, obs_date, available_at, value, vintage, fetched_at
					 FROM observations WHERE available_at <= ?`,
				)
				.iterate(asOf))
				putObs.run(r);
		})();
		const n = (
			db.prepare("SELECT count(*) n FROM series").get() as { n: number }
		).n;
		db.pragma("journal_mode = DELETE"); // leaves no -wal/-shm behind
		return n;
	} finally {
		db.close();
	}
}

const FIXTURE_SOURCE = "eval-fixture";

/** Checked before anything is written; throws on a late or duplicate fixture. */
function checkFixtures(news: FixtureNews[], asOf: UtcString): void {
	const seen = new Set<string>();
	for (const n of news) {
		if (seen.has(n.id)) throw new Error(`duplicate fixture id ${n.id}`);
		seen.add(n.id);
		if (n.published_at > asOf) {
			throw new Error(
				`${n.id}: published_at ${n.published_at} is after as_of ${asOf}`,
			);
		}
	}
}

/**
 * Creates the event tables in the snapshot, copies the news (with symbols) and
 * calendar rows available at `asOf` when the source has those tables, and
 * inserts the fixture news. Leaves the snapshot in journal_mode = DELETE.
 */
function copyEvents(
	src: Database.Database,
	dbPath: string,
	asOf: UtcString,
	fixtures: FixtureNews[],
): void {
	new EventStore(dbPath).close(); // creates the tables
	const db = new Database(dbPath);
	try {
		const has = (t: string): boolean =>
			src
				.prepare(
					"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
				)
				.get(t) !== undefined;
		const putNews = db.prepare(
			`INSERT INTO news
			   (id, source, title, summary, url, published_at, available_at, fetched_at)
			 VALUES (@id, @source, @title, @summary, @url, @published_at, @available_at, @fetched_at)`,
		);
		const putSym = db.prepare(
			"INSERT INTO news_symbols (news_id, symbol) VALUES (@news_id, @symbol)",
		);
		const putCal = db.prepare(
			`INSERT INTO calendar
			   (id, source, symbol, kind, event_date, time_of_day, fiscal_period,
			    eps_forecast, available_at, fetched_at)
			 VALUES (@id, @source, @symbol, @kind, @event_date, @time_of_day, @fiscal_period,
			    @eps_forecast, @available_at, @fetched_at)`,
		);
		db.transaction(() => {
			if (has("news")) {
				for (const r of src
					.prepare(
						`SELECT id, source, title, summary, url, published_at, available_at, fetched_at
						 FROM news WHERE available_at <= ?`,
					)
					.iterate(asOf))
					putNews.run(r);
				if (has("news_symbols"))
					for (const r of src
						.prepare(
							`SELECT news_id, symbol FROM news_symbols
							 WHERE news_id IN (SELECT id FROM news WHERE available_at <= ?)`,
						)
						.iterate(asOf))
						putSym.run(r);
			}
			if (has("calendar"))
				for (const r of src
					.prepare(
						`SELECT id, source, symbol, kind, event_date, time_of_day, fiscal_period,
						        eps_forecast, available_at, fetched_at
						 FROM calendar WHERE available_at <= ?`,
					)
					.iterate(asOf))
					putCal.run(r);
			for (const n of fixtures) {
				putNews.run({
					id: n.id,
					source: FIXTURE_SOURCE,
					title: n.title,
					summary: n.summary,
					url: n.url,
					published_at: n.published_at,
					available_at: n.published_at,
					fetched_at: n.published_at,
				});
				for (const symbol of n.symbols) putSym.run({ news_id: n.id, symbol });
			}
		})();
		db.pragma("journal_mode = DELETE"); // leaves no -wal/-shm behind
	} finally {
		db.close();
	}
}

function contentSummary(dbPath: string): NonNullable<Manifest["content"]> {
	const db = new Database(dbPath, { readonly: true });
	try {
		const series = db
			.prepare(
				`SELECT s.id AS id, s.source AS source,
				        (SELECT count(*) FROM observations o WHERE o.series_id = s.id) AS rows
				 FROM series s ORDER BY s.id`,
			)
			.all() as { id: string; source: string; rows: number }[];
		const news: Record<string, number> = {};
		for (const r of db
			.prepare(
				"SELECT source, count(*) AS n FROM news GROUP BY source ORDER BY source",
			)
			.all() as { source: string; n: number }[])
			news[r.source] = r.n;
		const calendar = (
			db.prepare("SELECT count(*) AS n FROM calendar").get() as { n: number }
		).n;
		return { series, news, calendar };
	} finally {
		db.close();
	}
}

/** Undo a failed export: remove what was created, keep a pre-existing (empty) `out`. */
function cleanup(out: string, created: boolean): void {
	if (!existsSync(out)) return;
	if (created) {
		rmSync(out, { recursive: true, force: true });
		return;
	}
	for (const e of readdirSync(out)) {
		rmSync(join(out, e), { recursive: true, force: true });
	}
}

/**
 * Builds a frozen snapshot under `out`: a home directory holding only the
 * series rows available at `asOf` plus a ledger replayed by one 07:00 ET
 * sync + reconcile per day, and a manifest.json of file hashes.
 *
 * Inputs (scenario file, asOf, source store) are validated before `out` is
 * touched; the source store is opened read-only. Refuses a non-empty `out`,
 * and on failure removes whatever it had written there.
 */
export async function exportSnapshot(
	scenarioFile: string,
	seriesHome: string,
	asOf: UtcString,
	out: string,
	opts: { news?: FixtureNews[] } = {},
): Promise<Manifest> {
	if (existsSync(out) && readdirSync(out).length > 0) {
		throw new Error(`refusing to overwrite non-empty output directory: ${out}`);
	}
	const asOfDt = parseUtc(asOf);
	const fixtures = opts.news ?? [];
	checkFixtures(fixtures, asOf);
	const { script, sha } = readScenario(scenarioFile);
	const src = openSource(seriesHome);

	const created = !existsSync(out);
	try {
		const home = join(out, "home");
		mkdirSync(out, { recursive: true });
		ensureLayout(home);
		const dbPath = join(home, "series", "series.sqlite");
		let seriesCount: number;
		try {
			seriesCount = copySeries(src, dbPath, asOf);
			copyEvents(src, dbPath, asOf, fixtures);
		} finally {
			src.close();
		}

		const store = new SqliteSeriesStore(dbPath, { readonly: true });
		const ledger = new Ledger(home);
		try {
			const last = etDate(asOfDt);
			for (let d = script.startDate; d <= last; d = addDays(d, 1)) {
				const now = atEt(d, "07:00");
				if (now > asOfDt) break;
				// Everything for day d, including event generation, reads only data
				// visible at d's 07:00 ET: a later revision must not leak backwards.
				const prices = new SeriesPriceSource(store, isoUtc(now), script);
				const state = generate(script, prices, stateDate(now));
				await syncBrokerage(
					new MockSnapTradeClient(state, prices, () => now),
					ledger,
					now,
				);
				runDailyReconcile(ledger, now, prices);
			}
		} finally {
			store.close();
		}

		const files: Record<string, string> = {};
		for (const f of listFiles(out)) {
			files[relative(out, f).split(sep).join("/")] = sha256(readFileSync(f));
		}
		const manifest: Manifest = {
			scenario: script.name,
			scenarioSha256: sha,
			seed: script.seed,
			asOf,
			specCommit: "d3236933aaa0",
			createdAt: isoUtc(DateTime.utc()),
			seriesCount,
			files,
			content: contentSummary(dbPath),
			...(fixtures.length > 0
				? { fixtures: fixtures.map((n) => n.id).sort() }
				: {}),
		};
		writeFileSync(
			join(out, "manifest.json"),
			`${JSON.stringify(manifest, null, "\t")}\n`,
		);
		return manifest;
	} catch (e) {
		cleanup(out, created);
		throw e;
	}
}
