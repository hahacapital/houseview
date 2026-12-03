import { renameSync, rmSync } from "node:fs";
import type Database from "better-sqlite3";

/** One schema step: running `sql` on a database at version `to - 1` brings it to `to`. */
export interface Migration {
	to: number;
	sql: string;
}

const V1 = `
CREATE TABLE IF NOT EXISTS meta(schema_version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
  max_attempts INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS attempts(
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), n INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','stale')),
  pid INTEGER, token_id TEXT, session_id TEXT, started_at TEXT NOT NULL, ended_at TEXT,
  cost_usd TEXT, error TEXT, UNIQUE(job_id,n));
CREATE TABLE IF NOT EXISTS tokens(
  id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, scopes TEXT NOT NULL, depth INTEGER NOT NULL,
  parent_id TEXT, attempt_id TEXT, expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inbox(
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, event_key TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','processing','done','failed')),
  received_at TEXT NOT NULL, processed_at TEXT, error TEXT, UNIQUE(source,event_key));
CREATE TABLE IF NOT EXISTS outbox(
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, idem_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
  job_id TEXT, attempt_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','sending','done','failed')),
  tries INTEGER NOT NULL DEFAULT 0, next_at TEXT, last_error TEXT, created_at TEXT NOT NULL, done_at TEXT);
`;

/**
 * Everything plan 6 needs, created at once so its parts never add migrations of
 * their own (see the plan's merge-conflict conventions).
 */
const V2 = `
ALTER TABLE jobs ADD COLUMN parent_id TEXT;
ALTER TABLE attempts ADD COLUMN harness TEXT;
ALTER TABLE attempts ADD COLUMN model TEXT;
ALTER TABLE attempts ADD COLUMN tokens_in INTEGER;
ALTER TABLE attempts ADD COLUMN tokens_out INTEGER;
ALTER TABLE attempts ADD COLUMN cost_estimated INTEGER;
ALTER TABLE attempts ADD COLUMN pid_started TEXT;
ALTER TABLE outbox ADD COLUMN uncertain INTEGER NOT NULL DEFAULT 0;
CREATE TABLE proposals(
  id TEXT PRIMARY KEY, change TEXT NOT NULL, preview TEXT NOT NULL,
  base_hashes TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','awaiting_confirmation','applied','cancelled','expired')),
  client TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, decided_at TEXT);
CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX jobs_parent ON jobs(parent_id);
`;

export const MIGRATIONS: readonly Migration[] = [
	{ to: 1, sql: V1 },
	{ to: 2, sql: V2 },
];
export const CURRENT_SCHEMA = 2;

/** state.sqlite was written by a newer Houseview; the daemon must not start. */
export class SchemaTooNew extends Error {
	constructor(
		readonly path: string,
		readonly found: number,
		readonly supported: number,
	) {
		super(
			`数据目录来自更新版本的 Houseview（schema ${found}），请升级。文件 ${path}，本版本支持到 schema ${supported}`,
		);
		this.name = "SchemaTooNew";
	}
}

function readVersion(db: Database.Database): number {
	const hasMeta = db
		.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'")
		.get();
	if (!hasMeta) return 0;
	const r = db.prepare("SELECT schema_version v FROM meta").get() as
		| { v: number }
		| undefined;
	return r?.v ?? 0;
}

/** Consistent copy of the open database; written beside it, then renamed into place. */
function backup(db: Database.Database, dest: string): void {
	const tmp = `${dest}.tmp`;
	rmSync(tmp, { force: true });
	db.prepare("VACUUM INTO ?").run(tmp);
	renameSync(tmp, dest);
}

/**
 * Bring `db` up to the last migration's version, or fail leaving it unchanged.
 * An existing database is first copied to `<path>.bak-v<from>`; every step and
 * the version bump then run in one transaction.
 */
export function migrate(
	db: Database.Database,
	path: string,
	migrations: readonly Migration[] = MIGRATIONS,
): { from: number; to: number } {
	migrations.forEach((m, i) => {
		if (m.to !== i + 1)
			throw new Error(`migration ${i + 1} is missing (found to=${m.to})`);
	});
	const target = migrations.length;
	const from = readVersion(db);
	if (from > target) throw new SchemaTooNew(path, from, target);
	if (from === target) return { from, to: target };
	if (from > 0 && path !== ":memory:") backup(db, `${path}.bak-v${from}`);
	db.transaction(() => {
		for (const m of migrations.slice(from)) db.exec(m.sql);
		const n = db.prepare("UPDATE meta SET schema_version=?").run(target);
		if (n.changes === 0)
			db.prepare("INSERT INTO meta(schema_version) VALUES (?)").run(target);
	})();
	return { from, to: target };
}
