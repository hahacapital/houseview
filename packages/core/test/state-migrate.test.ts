import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import {
	CURRENT_SCHEMA,
	MIGRATIONS,
	migrate,
	SchemaTooNew,
} from "../src/state/migrate.js";
import { StateStore } from "../src/state/store.js";

const clock = () => DateTime.fromISO("2026-12-03T00:00:00Z", { zone: "utc" });

/** The v1 schema exactly as plan 2 shipped it, kept here so a later edit to the migration cannot hide. */
const V1 = `
CREATE TABLE meta(schema_version INTEGER NOT NULL);
CREATE TABLE jobs(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed','cancelled')),
  max_attempts INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE attempts(
  id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), n INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','stale')),
  pid INTEGER, token_id TEXT, session_id TEXT, started_at TEXT NOT NULL, ended_at TEXT,
  cost_usd TEXT, error TEXT, UNIQUE(job_id,n));
CREATE TABLE tokens(
  id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, scopes TEXT NOT NULL, depth INTEGER NOT NULL,
  parent_id TEXT, attempt_id TEXT, expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE inbox(
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, event_key TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','processing','done','failed')),
  received_at TEXT NOT NULL, processed_at TEXT, error TEXT, UNIQUE(source,event_key));
CREATE TABLE outbox(
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, idem_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
  job_id TEXT, attempt_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','sending','done','failed')),
  tries INTEGER NOT NULL DEFAULT 0, next_at TEXT, last_error TEXT, created_at TEXT NOT NULL, done_at TEXT);
INSERT INTO meta(schema_version) VALUES (1);
`;

function tmpPath(): string {
	return join(mkdtempSync(join(tmpdir(), "hv-mig-")), "state.sqlite");
}
function v1Db(path: string): void {
	const db = new Database(path);
	db.pragma("journal_mode = WAL");
	db.exec(V1);
	const t = "2026-01-01T00:00:00Z";
	db.prepare(
		"INSERT INTO jobs VALUES ('j1','analyze','k1','{}','running',3,?,?)",
	).run(t, t);
	db.prepare(
		"INSERT INTO attempts(id,job_id,n,status,pid,started_at) VALUES ('a1','j1',1,'running',42,?)",
	).run(t);
	db.prepare(
		"INSERT INTO outbox(kind,idem_key,payload,status,created_at) VALUES ('spawn','spawn:a1','{}','pending',?)",
	).run(t);
	db.close();
}
function version(path: string): number {
	const db = new Database(path, { readonly: true });
	const r = db.prepare("SELECT schema_version v FROM meta").get() as {
		v: number;
	};
	db.close();
	return r.v;
}
function tables(db: Database.Database): string[] {
	return (
		db
			.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY 1")
			.all() as { name: string }[]
	).map((r) => r.name);
}
const hash = (p: string) =>
	createHash("sha256").update(readFileSync(p)).digest("hex");

describe("state.sqlite migrations", () => {
	test("migrations are contiguous and end at CURRENT_SCHEMA", () => {
		expect(CURRENT_SCHEMA).toBe(2);
		expect(MIGRATIONS.map((m) => m.to)).toEqual([1, 2]);
	});

	test("a new database starts at the current schema with the v2 tables", () => {
		const path = tmpPath();
		new StateStore(path, clock).close();
		expect(version(path)).toBe(2);
		const db = new Database(path, { readonly: true });
		expect(tables(db)).toEqual(
			expect.arrayContaining(["proposals", "kv", "jobs", "attempts"]),
		);
		db.close();
		// Nothing to back up for a database that did not exist.
		expect(existsSync(`${path}.bak-v0`)).toBe(false);
		// Reopening is a no-op.
		new StateStore(path, clock).close();
		expect(version(path)).toBe(2);
	});

	test("a v1 database upgrades in place, keeps its rows and leaves a backup", () => {
		const path = tmpPath();
		v1Db(path);
		const store = new StateStore(path, clock);
		expect(store.getJob("j1")?.status).toBe("running");
		expect(store.getAttempt("a1")?.pid).toBe(42);
		store.close();
		expect(version(path)).toBe(2);
		const db = new Database(path, { readonly: true });
		expect(
			db.prepare("SELECT parent_id FROM jobs WHERE id='j1'").get(),
		).toEqual({ parent_id: null });
		expect(
			db
				.prepare(
					"SELECT harness, model, tokens_in, tokens_out, cost_estimated, pid_started FROM attempts WHERE id='a1'",
				)
				.get(),
		).toEqual({
			harness: null,
			model: null,
			tokens_in: null,
			tokens_out: null,
			cost_estimated: null,
			pid_started: null,
		});
		expect(db.prepare("SELECT uncertain FROM outbox").get()).toEqual({
			uncertain: 0,
		});
		expect(
			db
				.prepare("SELECT name FROM sqlite_master WHERE name='jobs_parent'")
				.get(),
		).toEqual({ name: "jobs_parent" });
		db.close();
		// The backup is the database as it was before the upgrade.
		expect(version(`${path}.bak-v1`)).toBe(1);
		const bak = new Database(`${path}.bak-v1`, { readonly: true });
		expect(bak.prepare("SELECT id FROM jobs").all()).toEqual([{ id: "j1" }]);
		expect(tables(bak)).not.toContain("proposals");
		bak.close();
	});

	test("proposals.status is constrained", () => {
		const path = tmpPath();
		new StateStore(path, clock).close();
		const db = new Database(path);
		const ins = db.prepare(
			"INSERT INTO proposals(id,change,preview,base_hashes,status,created_at,expires_at) VALUES (?,'{}','{}','{}',?,'t','t')",
		);
		for (const s of [
			"open",
			"awaiting_confirmation",
			"applied",
			"cancelled",
			"expired",
		])
			ins.run(s, s);
		expect(() => ins.run("x", "bogus")).toThrow(/CHECK/);
		db.close();
	});

	test("a newer database fails with SchemaTooNew and is left byte-for-byte untouched", () => {
		const path = tmpPath();
		new StateStore(path, clock).close();
		const db = new Database(path);
		db.prepare("UPDATE meta SET schema_version=99").run();
		db.close();
		const before = hash(path);
		let err: unknown;
		try {
			new StateStore(path, clock);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(SchemaTooNew);
		expect((err as Error).message).toContain(
			"数据目录来自更新版本的 Houseview（schema 99），请升级",
		);
		expect((err as Error).message).toContain(path);
		expect(hash(path)).toBe(before);
		expect(version(path)).toBe(99);
		expect(existsSync(`${path}.bak-v99`)).toBe(false);
	});

	test("a failing migration rolls back the version and every table", () => {
		const path = tmpPath();
		v1Db(path);
		const db = new Database(path);
		const broken = [
			MIGRATIONS[0] as (typeof MIGRATIONS)[number],
			{ to: 2, sql: "CREATE TABLE half_done(a); SELEC broken;" },
		];
		expect(() => migrate(db, path, broken)).toThrow();
		expect(tables(db)).not.toContain("half_done");
		db.close();
		expect(version(path)).toBe(1);
		// The real migration still works afterwards.
		new StateStore(path, clock).close();
		expect(version(path)).toBe(2);
	});

	test("migrate reports the versions it moved between", () => {
		const db = new Database(":memory:");
		expect(migrate(db, ":memory:")).toEqual({ from: 0, to: 2 });
		expect(migrate(db, ":memory:")).toEqual({ from: 2, to: 2 });
		db.close();
	});

	test("a gap in the migration list is a programming error", () => {
		const db = new Database(":memory:");
		expect(() =>
			migrate(db, ":memory:", [
				{ to: 1, sql: "CREATE TABLE meta(schema_version INTEGER NOT NULL)" },
				{ to: 3, sql: "" },
			]),
		).toThrow(/migration 2/);
		db.close();
	});
});
