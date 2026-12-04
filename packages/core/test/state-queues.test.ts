import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import { OutboxDispatcher } from "../src/state/dispatch.js";
import { recover } from "../src/state/recover.js";
import { StateStore } from "../src/state/store.js";
import { isoUtc } from "../src/time.js";

function mk() {
	const dir = mkdtempSync(join(tmpdir(), "hv-queues-"));
	let now = DateTime.fromISO("2025-01-01T00:00:00Z", { zone: "utc" });
	const path = join(dir, "state.sqlite");
	const store = new StateStore(path, () => now);
	return {
		store,
		path,
		advance: (s: number) => {
			now = now.plus({ seconds: s });
		},
		at: (s: number) => isoUtc(now.plus({ seconds: s })),
	};
}

describe("inbox", () => {
	test("dedupes on (source, eventKey) and claims pending rows", () => {
		const { store } = mk();
		expect(store.inboxPut("snaptrade", "e1", { a: 1 })).toBe(true);
		expect(store.inboxPut("snaptrade", "e1", { a: 2 })).toBe(false);
		expect(store.inboxPut("other", "e1", {})).toBe(true);
		const rows = store.inboxClaim(10);
		expect(rows).toHaveLength(2);
		expect(rows[0]?.status).toBe("processing");
		expect(rows[0]?.payload).toEqual({ a: 1 });
		expect(store.inboxClaim(10)).toHaveLength(0);
		store.inboxDone(rows[0]?.id as number);
		store.inboxDone(rows[1]?.id as number, "boom");
	});
});

describe("outbox", () => {
	test("dedupes, including after done; done rows are never claimed again", () => {
		const { store } = mk();
		expect(store.outboxPut("notify", "k1", { m: 1 })).toBe(true);
		expect(store.outboxPut("notify", "k1", { m: 1 })).toBe(false);
		const [row] = store.outboxClaim(5);
		expect(row?.status).toBe("sending");
		expect(row?.tries).toBe(1);
		store.outboxDone(row?.id as number);
		expect(store.outboxPut("notify", "k1", { m: 1 })).toBe(false);
		expect(store.outboxClaim(5)).toHaveLength(0);
	});

	test("outboxFail with retryAt reschedules; null fails", () => {
		const { store, advance, at } = mk();
		store.outboxPut("notify", "k1", {});
		const [r] = store.outboxClaim(1);
		store.outboxFail(r?.id as number, "e", at(30));
		expect(store.outboxClaim(1)).toHaveLength(0);
		advance(30);
		const [r2] = store.outboxClaim(1);
		expect(r2?.tries).toBe(2);
		store.outboxFail(r2?.id as number, "e", null);
		advance(1000);
		expect(store.outboxClaim(1)).toHaveLength(0);
	});
});

describe("OutboxDispatcher", () => {
	test("success calls handler once and marks done", async () => {
		const { store } = mk();
		store.outboxPut("notify", "k1", { m: 1 });
		let calls = 0;
		const d = new OutboxDispatcher(store, {
			notify: async () => {
				calls++;
			},
		});
		expect(await d.tick()).toBe(1);
		expect(await d.tick()).toBe(0);
		expect(calls).toBe(1);
		expect(store.outboxPut("notify", "k1", {})).toBe(false);
	});

	test("failure backs off, then retries successfully after clock advance", async () => {
		const { store, advance } = mk();
		store.outboxPut("notify", "k1", {});
		let n = 0;
		const d = new OutboxDispatcher(store, {
			notify: async () => {
				if (++n === 1) throw new Error("down");
			},
		});
		expect(await d.tick()).toBe(1);
		expect(await d.tick()).toBe(0); // backoff 60s not yet elapsed
		advance(59);
		expect(await d.tick()).toBe(0);
		advance(1);
		expect(await d.tick()).toBe(1);
		expect(n).toBe(2);
		advance(10_000);
		expect(await d.tick()).toBe(0);
	});

	test("gives up as failed after 8 tries", async () => {
		const { store, advance } = mk();
		store.outboxPut("notify", "k1", {});
		let n = 0;
		const d = new OutboxDispatcher(
			store,
			{
				notify: async () => {
					n++;
					throw new Error("x");
				},
			},
			{ backoffSec: () => 1 },
		);
		for (let i = 0; i < 12; i++) {
			await d.tick();
			advance(5);
		}
		expect(n).toBe(8);
	});

	test("a DB error while marking done leads to a resend, not a lost row", async () => {
		const { store, advance } = mk();
		store.outboxPut("notify", "k1", {});
		const realDone = store.outboxDone.bind(store);
		let failDone = true;
		store.outboxDone = (id) => {
			if (failDone) {
				failDone = false;
				throw new Error("SQLITE_BUSY");
			}
			realDone(id);
		};
		let calls = 0;
		const d = new OutboxDispatcher(store, {
			notify: async () => void calls++,
		});
		expect(await d.tick()).toBe(1);
		expect(store.getOutbox(1)).toMatchObject({
			status: "pending",
			lastError: "SQLITE_BUSY",
		});
		advance(60);
		expect(await d.tick()).toBe(1);
		expect(calls).toBe(2);
		expect(store.getOutbox(1)?.status).toBe("done");
	});

	test("a hung handler times out, is aborted, and its row is retried", async () => {
		const { store } = mk();
		store.outboxPut("notify", "k1", {});
		store.outboxPut("notify", "k2", {});
		let signal: AbortSignal | undefined;
		const seen: string[] = [];
		const d = new OutboxDispatcher(
			store,
			{
				notify: (row, s) => {
					seen.push(row.idemKey);
					if (row.idemKey === "k2") return Promise.resolve();
					signal = s;
					return new Promise(() => {}); // never settles
				},
			},
			{ rowTimeoutMs: 50 },
		);
		expect(await d.tick()).toBe(2);
		expect(seen).toEqual(["k1", "k2"]);
		expect(signal?.aborted).toBe(true);
		expect(store.getOutbox(1)).toMatchObject({
			status: "pending",
			tries: 1,
			lastError: "outbox handler timed out after 50 ms",
		});
		expect(store.getOutbox(2)?.status).toBe("done");
	});

	test("stop() ends a hung tick at once; unfinished rows stay sending for recovery", async () => {
		const { store } = mk();
		store.outboxPut("notify", "k1", {});
		store.outboxPut("notify", "k2", {});
		let started!: () => void;
		const inHandler = new Promise<void>((r) => {
			started = r;
		});
		let signal: AbortSignal | undefined;
		let calls = 0;
		const d = new OutboxDispatcher(store, {
			notify: (_row, s) => {
				calls++;
				signal = s;
				started();
				return new Promise(() => {});
			},
		});
		const tick = d.tick();
		await inHandler;
		d.stop();
		expect(await tick).toBe(2);
		expect(calls).toBe(1);
		expect(signal?.aborted).toBe(true);
		expect(store.getOutbox(1)?.status).toBe("sending");
		expect(store.getOutbox(2)?.status).toBe("sending");
		expect(await d.tick()).toBe(0); // stopped: claims nothing
		expect(store.outboxResetSending()).toBe(2);
	});

	test("kind without handler stays pending and keeps tries at 0", async () => {
		const { store } = mk();
		store.outboxPut("mystery", "k1", {});
		const d = new OutboxDispatcher(store, {});
		expect(await d.tick()).toBe(0);
		expect(await d.tick()).toBe(0);
		const [row] = store.outboxClaim(1);
		expect(row?.tries).toBe(1);
	});
});

describe("recover", () => {
	test("stales every running attempt, revokes token, requeues/fails jobs, resets queues", () => {
		const { store, path } = mk();
		const ja = store.enqueueJob({ kind: "x", key: "a", payload: {} });
		const jb = store.enqueueJob({ kind: "x", key: "b", payload: {} });
		const jc = store.enqueueJob({
			kind: "x",
			key: "c",
			payload: {},
			maxAttempts: 1,
		});
		const jd = store.enqueueJob({ kind: "x", key: "d", payload: {} });
		const a = store.startAttempt(ja.id, { scopes: ["series"], ttlSec: 600 });
		const b = store.startAttempt(jb.id, { scopes: ["series"], ttlSec: 600 });
		const c = store.startAttempt(jc.id, { scopes: ["series"], ttlSec: 600 });
		const d = store.startAttempt(jd.id, { scopes: ["series"], ttlSec: 600 });
		store.setAttemptPid(a.attempt.id, 111); // dead
		// alive, but no recorded start time: never killed (could be a reused
		// pid), still stale since its daemon is gone (plan 6 〔我定〕10)
		store.setAttemptPid(b.attempt.id, 222);
		store.setAttemptPid(d.attempt.id, 333); // dead, but job cancelled
		// c has null pid -> stale
		const raw = new Database(path);
		raw.prepare("UPDATE jobs SET status='cancelled' WHERE id=?").run(jd.id);
		raw.close();
		store.outboxPut("notify", "s1", {});
		store.outboxClaim(1);
		store.inboxPut("s", "e", {});
		store.inboxClaim(1);

		const killed: number[] = [];
		const ops = {
			startTime: () => "1",
			kill: (pid: number) => killed.push(pid),
		};
		const rep = recover(store, (pid) => pid === 222, ops);
		expect(rep.staleAttempts.sort()).toEqual(
			[a.attempt.id, b.attempt.id, c.attempt.id, d.attempt.id].sort(),
		);
		expect(killed).toEqual([]);
		expect(store.getAttempt(a.attempt.id)?.status).toBe("stale");
		expect(store.getAttempt(b.attempt.id)?.status).toBe("stale");
		expect(store.verifyToken(a.token)).toBeNull();
		expect(store.verifyToken(b.token)).toBeNull();
		expect(store.getJob(ja.id)?.status).toBe("queued");
		expect(store.getJob(jb.id)?.status).toBe("queued");
		expect(store.getJob(jc.id)?.status).toBe("failed");
		expect(store.getJob(jd.id)?.status).toBe("cancelled");
		expect(rep.requeuedJobs).toEqual([ja.id, jb.id]);
		expect(rep.failedJobs).toEqual([jc.id]);
		expect(rep.resetOutbox).toBe(1);
		expect(rep.resetInbox).toBe(1);

		const again = recover(store, (pid) => pid === 222, ops);
		expect(again).toEqual({
			staleAttempts: [],
			requeuedJobs: [],
			failedJobs: [],
			resetOutbox: 0,
			resetInbox: 0,
		});
		expect(store.outboxClaim(5)).toHaveLength(1);
	});

	test("getOutbox and getInbox read without changing status", () => {
		const { store } = mk();
		store.outboxPut("push", "k1", { a: 1 });
		store.inboxPut("src", "e1", { b: 2 });
		expect(store.getOutbox(1)?.status).toBe("pending");
		expect(store.getOutbox(1)?.idemKey).toBe("k1");
		expect(store.getInbox(1)?.status).toBe("pending");
		expect(store.getInbox(1)?.eventKey).toBe("e1");
		expect(store.getOutbox(99)).toBeNull();
		expect(store.getInbox(99)).toBeNull();
		expect(store.outboxClaim(5)).toHaveLength(1);
	});
});
