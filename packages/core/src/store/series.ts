import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
	IsoDate,
	Observation,
	Point,
	SeriesMeta,
	UtcString,
} from "@houseview/protocol";
import { zIsoDate, zObservation, zUtc } from "@houseview/protocol";
import Database from "better-sqlite3";

export interface SeriesStore {
	upsertSeries(m: SeriesMeta): void;
	getMeta(id: string): SeriesMeta | null;
	search(q: string): SeriesMeta[];
	addObservations(obs: Observation[]): number;
	query(
		ids: string[],
		asOf: UtcString,
		start?: IsoDate,
		end?: IsoDate,
	): Record<string, Point[]>;
}

/** Walk up from this module until the repo root, then return dataengine/sql/<name>. */
export function findSql(name: string): string {
	const rel = join("dataengine", "sql", name);
	let dir = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		const candidate = join(dir, rel);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) throw new Error(`cannot locate ${rel}`);
		dir = parent;
	}
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS series (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  unit TEXT NOT NULL,
  freq TEXT NOT NULL,
  release_lag TEXT,
  connector_hash TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS observations (
  series_id TEXT NOT NULL,
  obs_date TEXT NOT NULL,
  available_at TEXT NOT NULL,
  value REAL,
  vintage TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (series_id, obs_date, vintage)
);
CREATE INDEX IF NOT EXISTS observations_series_available
  ON observations (series_id, available_at);
`;

interface SeriesRow {
	id: string;
	name: string;
	source: string;
	unit: string;
	freq: SeriesMeta["freq"];
	release_lag: string | null;
	connector_hash: string;
	license: string;
}

interface PointRow {
	series_id: string;
	obs_date: string;
	value: number | null;
	available_at: string;
	vintage: string;
}

function toMeta(r: SeriesRow): SeriesMeta {
	const m: SeriesMeta = {
		id: r.id,
		name: r.name,
		source: r.source,
		unit: r.unit,
		freq: r.freq,
		connectorHash: r.connector_hash,
		license: r.license,
	};
	if (r.release_lag !== null) m.releaseLag = r.release_lag;
	return m;
}

export class SqliteSeriesStore implements SeriesStore {
	private readonly db: Database.Database;
	private readonly asOfSql: string;

	constructor(path: string, opts?: { readonly?: boolean }) {
		const readonly = opts?.readonly ?? false;
		this.asOfSql = readFileSync(findSql("as_of.sql"), "utf8");
		this.db = new Database(path, { readonly });
		if (!readonly) {
			this.db.pragma("journal_mode = WAL");
			this.db.exec(SCHEMA);
		}
	}

	close(): void {
		this.db.close();
	}

	upsertSeries(m: SeriesMeta): void {
		this.db
			.prepare(
				`INSERT INTO series (id, name, source, unit, freq, release_lag, connector_hash, license)
				 VALUES (@id, @name, @source, @unit, @freq, @releaseLag, @connectorHash, @license)
				 ON CONFLICT(id) DO UPDATE SET
				   name = excluded.name, source = excluded.source, unit = excluded.unit,
				   freq = excluded.freq, release_lag = excluded.release_lag,
				   connector_hash = excluded.connector_hash, license = excluded.license`,
			)
			.run({
				...m,
				releaseLag: m.releaseLag ?? null,
				connectorHash: m.connectorHash ?? "",
				license: m.license ?? "",
			});
	}

	getMeta(id: string): SeriesMeta | null {
		const r = this.db.prepare("SELECT * FROM series WHERE id = ?").get(id) as
			| SeriesRow
			| undefined;
		return r ? toMeta(r) : null;
	}

	search(q: string): SeriesMeta[] {
		const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
		const rows = this.db
			.prepare(
				`SELECT * FROM series
				 WHERE id LIKE @like ESCAPE '\\' OR name LIKE @like ESCAPE '\\'
				 ORDER BY id`,
			)
			.all({ like }) as SeriesRow[];
		return rows.map(toMeta);
	}

	addObservations(input: Observation[]): number {
		const obs = input.map((o) => zObservation.parse(o));
		const stmt = this.db.prepare(
			`INSERT OR IGNORE INTO observations
			   (series_id, obs_date, available_at, value, vintage, fetched_at)
			 VALUES (@seriesId, @obsDate, @availableAt, @value, @vintage, @fetchedAt)`,
		);
		return this.db.transaction((rows: Observation[]) => {
			let n = 0;
			for (const o of rows) {
				n += stmt.run({ ...o, vintage: o.vintage ?? "" }).changes;
			}
			return n;
		})(obs);
	}

	query(
		ids: string[],
		asOf: UtcString,
		start?: IsoDate,
		end?: IsoDate,
	): Record<string, Point[]> {
		zUtc.parse(asOf);
		if (start !== undefined) zIsoDate.parse(start);
		if (end !== undefined) zIsoDate.parse(end);
		const out: Record<string, Point[]> = {};
		for (const id of ids) out[id] = [];
		const rows = this.db.prepare(this.asOfSql).all({
			ids: JSON.stringify(ids),
			as_of: asOf,
			start: start ?? null,
			end: end ?? null,
		}) as PointRow[];
		for (const r of rows) {
			out[r.series_id]?.push({
				obsDate: r.obs_date,
				value: r.value,
				availableAt: r.available_at,
				vintage: r.vintage,
			});
		}
		return out;
	}
}
