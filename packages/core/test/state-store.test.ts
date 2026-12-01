import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import { ScopeError, StateStore } from "../src/state/store.js";

function mk() {
	const dir = mkdtempSync(join(tmpdir(), "hv-state-"));
	const path = join(dir, "state.sqlite");
	let now = DateTime.fromISO("2025-01-01T00:00:00Z", { zone: "utc" });
	const store = new StateStore(path, () => now);
	return {
		store,
		path,
		advance: (s: number) => {
			now = now.plus({ seconds: s });
		},
	};
}
function count(path: string, table: string): number {
	const db = new Database(path, { readonly: true });
	const n = (
		db.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }
	).c;
	db.close();
	return n;
}
const job = { kind: "analyze", key: "k1", payload: { a: 1 } };

describe("StateStore", () => {
	test("enqueue is idempotent by key", () => {
		const { store } = mk();
		const a = store.enqueueJob(job);
		const b = store.enqueueJob(job);
		expect(b.id).toBe(a.id);
		expect(store.listJobs()).toHaveLength(1);
		expect(a.maxAttempts).toBe(3);
		expect(store.listJobs("queued")).toHaveLength(1);
	});

	test("startAttempt runs job, issues token, writes spawn outbox", () => {
		const { store, path } = mk();
		const j = store.enqueueJob(job);
		const { attempt, token } = store.startAttempt(j.id, {
			scopes: ["series"],
			ttlSec: 60,
			spawn: { cmd: "x" },
		});
		expect(attempt.n).toBe(1);
		expect(attempt.status).toBe("running");
		expect(store.getJob(j.id)?.status).toBe("running");
		const info = store.verifyToken(token);
		expect(info?.scopes).toEqual(["series"]);
		expect(info?.depth).toBe(1);
		expect(info?.attemptId).toBe(attempt.id);
		const db = new Database(path, { readonly: true });
		const row = db
			.prepare(
				"SELECT kind, status, next_at, attempt_id, job_id FROM outbox WHERE idem_key=?",
			)
			.get(`spawn:${attempt.id}`) as Record<string, string>;
		db.close();
		expect(row.kind).toBe("spawn");
		expect(row.status).toBe("pending");
		expect(row.next_at).toBe("2025-01-01T00:00:00Z");
		expect(row.attempt_id).toBe(attempt.id);
		expect(row.job_id).toBe(j.id);
	});

	test("startAttempt is atomic on failure", () => {
		const { store, path } = mk();
		expect(() =>
			store.startAttempt("nope", { scopes: ["series"], ttlSec: 60, spawn: {} }),
		).toThrow();
		for (const t of ["jobs", "attempts", "tokens", "outbox"])
			expect(count(path, t)).toBe(0);
	});

	test("finishAttempt retries then fails; revokes token", () => {
		const { store } = mk();
		const j = store.enqueueJob(job);
		const fin = (expectStatus: string) => {
			const { attempt, token } = store.startAttempt(j.id, {
				scopes: ["news"],
				ttlSec: 60,
			});
			expect(
				store.finishAttempt(attempt.id, { status: "failed", error: "boom" }),
			).toBe(true);
			expect(store.verifyToken(token)).toBeNull();
			expect(store.getJob(j.id)?.status).toBe(expectStatus);
			return attempt.id;
		};
		fin("queued");
		fin("queued");
		const last = fin("failed");
		expect(store.finishAttempt(last, { status: "failed" })).toBe(false);
	});

	test("finishAttempt succeeded", () => {
		const { store } = mk();
		const j = store.enqueueJob(job);
		const { attempt } = store.startAttempt(j.id, { scopes: [], ttlSec: 60 });
		store.setAttemptPid(attempt.id, 42);
		store.setAttemptSession(attempt.id, "s1");
		expect(
			store.finishAttempt(attempt.id, { status: "succeeded", costUsd: "0.12" }),
		).toBe(true);
		expect(store.getJob(j.id)?.status).toBe("succeeded");
		expect(store.finishAttempt(attempt.id, { status: "succeeded" })).toBe(
			false,
		);
	});

	test("verifyToken rejects tamper, expiry, revoke, malformed", () => {
		const { store, advance } = mk();
		const t = store.issueToken({ scopes: ["series"], ttlSec: 10 });
		expect(store.verifyToken(t)).not.toBeNull();
		const bad = t.slice(0, -1) + (t.endsWith("A") ? "B" : "A");
		expect(store.verifyToken(bad)).toBeNull();
		expect(store.verifyToken("garbage")).toBeNull();
		expect(store.verifyToken("hvt_x")).toBeNull();
		const info = store.verifyToken(t);
		if (!info) throw new Error("no info");
		store.revokeToken(info.id);
		expect(store.verifyToken(t)).toBeNull();
		const t2 = store.issueToken({ scopes: ["series"], ttlSec: 10 });
		advance(10);
		expect(store.verifyToken(t2)).toBeNull();
	});

	test("child scopes and depth", () => {
		const { store } = mk();
		const p = store.issueToken({ scopes: ["series", "news"], ttlSec: 60 });
		expect(() =>
			store.issueToken({ scopes: ["portfolio"], ttlSec: 60, parentToken: p }),
		).toThrow(ScopeError);
		const c = store.issueToken({
			scopes: ["news"],
			ttlSec: 60,
			parentToken: p,
		});
		expect(store.verifyToken(c)?.depth).toBe(2);
		expect(() =>
			store.issueToken({ scopes: ["news"], ttlSec: 60, parentToken: c }),
		).toThrow(ScopeError);
		expect(() =>
			store.issueToken({
				scopes: ["news"],
				ttlSec: 60,
				parentToken: "hvt_bad.x",
			}),
		).toThrow(ScopeError);
	});

	test("startAttempt honours parentToken", () => {
		const { store } = mk();
		const p = store.issueToken({ scopes: ["series"], ttlSec: 60 });
		const j = store.enqueueJob(job);
		expect(() =>
			store.startAttempt(j.id, {
				scopes: ["news"],
				ttlSec: 60,
				parentToken: p,
			}),
		).toThrow(ScopeError);
		expect(store.getJob(j.id)?.status).toBe("queued");
		const { token } = store.startAttempt(j.id, {
			scopes: ["series"],
			ttlSec: 60,
			parentToken: p,
		});
		expect(store.verifyToken(token)?.depth).toBe(2);
	});

	test("secret plaintext is not stored", () => {
		const { store, path } = mk();
		const t = store.issueToken({ scopes: ["series"], ttlSec: 60 });
		const secret = t.split(".")[1] as string;
		store.close();
		const raw = readFileSync(path);
		const wal = (() => {
			try {
				return readFileSync(`${path}-wal`);
			} catch {
				return Buffer.alloc(0);
			}
		})();
		expect(raw.includes(secret)).toBe(false);
		expect(wal.includes(secret)).toBe(false);
		const db = new Database(path, { readonly: true });
		const all = JSON.stringify(db.prepare("SELECT * FROM tokens").all());
		db.close();
		expect(all.includes(secret)).toBe(false);
	});
});
