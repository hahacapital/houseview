import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Scope } from "@houseview/protocol";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import {
	InvalidParentToken,
	JobStateError,
	ScopeError,
	StateStore,
} from "../src/state/store.js";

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

	test("main-only groups never go into a token", () => {
		const { store, path } = mk();
		const j = store.enqueueJob(job);
		expect(() =>
			store.startAttempt(j.id, { scopes: ["news", "runs"], ttlSec: 60 }),
		).toThrow(new ScopeError("runs 只给主 agent"));
		expect(store.getJob(j.id)?.status).toBe("queued");
		for (const t of ["attempts", "tokens"]) expect(count(path, t)).toBe(0);
		for (const scopes of [["config"], ["portfolio", "vault"], ["connectors"]])
			expect(() =>
				store.issueToken({ scopes: scopes as Scope[], ttlSec: 60 }),
			).toThrow(ScopeError);
		const ok = store.issueToken({ scopes: ["records"], ttlSec: 60 });
		expect(store.verifyToken(ok)?.scopes).toEqual(["records"]);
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

	test("startAttempt rolls back after earlier writes (ScopeError)", () => {
		const { store, path } = mk();
		const p = store.issueToken({ scopes: ["series"], ttlSec: 60 });
		const tokensBefore = count(path, "tokens");
		const j = store.enqueueJob(job);
		expect(() =>
			store.startAttempt(j.id, {
				scopes: ["news"],
				ttlSec: 60,
				parentToken: p,
				spawn: {},
			}),
		).toThrow(ScopeError);
		expect(count(path, "attempts")).toBe(0);
		expect(count(path, "tokens")).toBe(tokensBefore);
		expect(count(path, "outbox")).toBe(0);
		expect(store.getJob(j.id)?.status).toBe("queued");
		const { attempt } = store.startAttempt(j.id, {
			scopes: ["series"],
			ttlSec: 60,
		});
		expect(attempt.n).toBe(1);
	});

	test("startAttempt rolls back when the outbox write fails", () => {
		const { store, path } = mk();
		const j = store.enqueueJob(job);
		// BigInt makes JSON.stringify throw after attempt, token and job writes.
		expect(() =>
			store.startAttempt(j.id, {
				scopes: ["series"],
				ttlSec: 60,
				spawn: { x: 1n },
			}),
		).toThrow();
		expect(count(path, "attempts")).toBe(0);
		expect(count(path, "tokens")).toBe(0);
		expect(count(path, "outbox")).toBe(0);
		expect(store.getJob(j.id)?.status).toBe("queued");
		expect(store.startAttempt(j.id, { scopes: [], ttlSec: 60 }).attempt.n).toBe(
			1,
		);
	});

	test("startAttempt requires a queued job", () => {
		const { store } = mk();
		const j = store.enqueueJob(job);
		store.startAttempt(j.id, { scopes: [], ttlSec: 60 });
		expect(() => store.startAttempt(j.id, { scopes: [], ttlSec: 60 })).toThrow(
			JobStateError,
		);
	});

	test("finishAttempt on a cancelled job keeps it cancelled", () => {
		const { store, path } = mk();
		const j = store.enqueueJob(job);
		const { attempt, token } = store.startAttempt(j.id, {
			scopes: ["news"],
			ttlSec: 60,
		});
		const db = new Database(path);
		db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(j.id);
		db.close();
		expect(store.finishAttempt(attempt.id, { status: "failed" })).toBe(true);
		expect(store.getAttempt(attempt.id)?.status).toBe("failed");
		expect(store.verifyToken(token)).toBeNull();
		expect(store.getJob(j.id)?.status).toBe("cancelled");
	});

	test("followUpAttempt settles one attempt and opens the next past maxAttempts, the job running throughout", () => {
		const { store } = mk();
		const j = store.enqueueJob({ ...job, maxAttempts: 1 });
		const first = store.startAttempt(j.id, { scopes: ["news"], ttlSec: 60 });
		const r = store.followUpAttempt(
			first.attempt.id,
			{ status: "succeeded", costUsd: "0.010000" },
			{ scopes: ["news"], ttlSec: 60, spawn: { spec: "x" } },
		);
		expect(r.settled).toBe(true);
		expect(r.next?.attempt.n).toBe(2);
		expect(store.getAttempt(first.attempt.id)?.status).toBe("succeeded");
		expect(store.verifyToken(first.token)).toBeNull();
		expect(store.verifyToken(r.next?.token as string)).not.toBeNull();
		expect(store.getJob(j.id)?.status).toBe("running");
		expect(store.outboxByIdem(`spawn:${r.next?.attempt.id}`)?.payload).toEqual({
			spec: "x",
		});
		// an attempt no longer running: nothing changes
		expect(
			store.followUpAttempt(
				first.attempt.id,
				{ status: "succeeded" },
				{ scopes: ["news"], ttlSec: 60 },
			),
		).toEqual({ settled: false, next: null });
		expect(store.listAttempts(j.id)).toHaveLength(2);
	});

	test("followUpAttempt on a cancelled job settles without a next attempt", () => {
		const { store, path } = mk();
		const j = store.enqueueJob(job);
		const { attempt } = store.startAttempt(j.id, {
			scopes: ["news"],
			ttlSec: 60,
		});
		const db = new Database(path);
		db.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(j.id);
		db.close();
		expect(
			store.followUpAttempt(
				attempt.id,
				{ status: "succeeded" },
				{ scopes: ["news"], ttlSec: 60 },
			),
		).toEqual({ settled: true, next: null });
		expect(store.getJob(j.id)?.status).toBe("cancelled");
		expect(store.listAttempts(j.id)).toHaveLength(1);
	});

	test("child token expiry is capped at parent's", () => {
		const { store, path } = mk();
		const p = store.issueToken({ scopes: ["series"], ttlSec: 10 });
		const c = store.issueToken({
			scopes: ["series"],
			ttlSec: 1000,
			parentToken: p,
		});
		const pi = store.verifyToken(p);
		const ci = store.verifyToken(c);
		expect(ci?.expiresAt).toBe(pi?.expiresAt);
		expect(ci?.expiresAt).toBe("2025-01-01T00:00:10Z");
		expect(count(path, "tokens")).toBe(2);
	});

	test("verifyToken fails for non-running attempt and unknown id", () => {
		const { store, path } = mk();
		const j = store.enqueueJob(job);
		const { attempt, token } = store.startAttempt(j.id, {
			scopes: ["news"],
			ttlSec: 60,
		});
		expect(store.verifyToken(token)).not.toBeNull();
		const db = new Database(path);
		db.prepare("UPDATE attempts SET status='stale' WHERE id=?").run(attempt.id);
		db.close();
		expect(store.verifyToken(token)).toBeNull();
		const secret = "A".repeat(43);
		expect(
			store.verifyToken(`hvt_00000000-0000-0000-0000-000000000000.${secret}`),
		).toBeNull();
	});
	test("child inherits parent's attempt: finishing it rejects the child", () => {
		const { store } = mk();
		const j = store.enqueueJob(job);
		const { attempt, token: p } = store.startAttempt(j.id, {
			scopes: ["series", "news"],
			ttlSec: 600,
		});
		const c = store.issueToken({
			scopes: ["news"],
			ttlSec: 600,
			parentToken: p,
		});
		expect(store.verifyToken(c)?.attemptId).toBe(attempt.id);
		store.finishAttempt(attempt.id, { status: "succeeded" });
		expect(store.verifyToken(c)).toBeNull();
	});

	test("revoking an unbound parent rejects its child", () => {
		const { store } = mk();
		const p = store.issueToken({ scopes: ["series"], ttlSec: 600 });
		const c = store.issueToken({
			scopes: ["series"],
			ttlSec: 600,
			parentToken: p,
		});
		expect(store.verifyToken(c)).not.toBeNull();
		store.revokeToken(store.verifyToken(p)?.id as string);
		expect(store.verifyToken(c)).toBeNull();
	});

	test("child of a parent bound to another attempt is rejected when that attempt ends", () => {
		const { store } = mk();
		const j = store.enqueueJob(job);
		const { attempt, token: p } = store.startAttempt(j.id, {
			scopes: ["series"],
			ttlSec: 600,
		});
		const j2 = store.enqueueJob({ ...job, key: "k2" });
		const { attempt: a2, token: c } = store.startAttempt(j2.id, {
			scopes: ["series"],
			ttlSec: 600,
			parentToken: p,
		});
		expect(store.verifyToken(c)?.attemptId).toBe(a2.id);
		store.finishAttempt(attempt.id, { status: "failed" });
		expect(store.verifyToken(c)).toBeNull();
	});

	test("ttl must be 1..86400", () => {
		const { store } = mk();
		for (const ttlSec of [0, -1, 86401, 1e300, 1.5, Number.NaN])
			expect(() => store.issueToken({ scopes: ["series"], ttlSec })).toThrow(
				RangeError,
			);
		const j = store.enqueueJob(job);
		expect(() =>
			store.startAttempt(j.id, { scopes: ["series"], ttlSec: 1e300 }),
		).toThrow(RangeError);
		expect(store.getJob(j.id)?.status).toBe("queued");
		const t = store.issueToken({ scopes: ["series"], ttlSec: 86400 });
		expect(store.verifyToken(t)?.expiresAt).toBe("2025-01-02T00:00:00Z");
	});

	test("invalid parent throws InvalidParentToken (a ScopeError)", () => {
		const { store } = mk();
		const p = store.issueToken({ scopes: ["series"], ttlSec: 600 });
		store.revokeToken(store.verifyToken(p)?.id as string);
		let err: unknown;
		try {
			store.issueToken({ scopes: ["series"], ttlSec: 60, parentToken: p });
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(InvalidParentToken);
		expect(err).toBeInstanceOf(ScopeError);
	});
});
