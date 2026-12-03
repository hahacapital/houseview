import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import {
	OutboxDispatcher,
	OutboxGiveUp,
	OutboxRetryAt,
} from "../src/state/dispatch.js";
import { recover } from "../src/state/recover.js";
import { StateStore } from "../src/state/store.js";

/** State-store plumbing plan 6 D2 added for the push service. */
function mk() {
	const dir = mkdtempSync(join(tmpdir(), "hv-pushq-"));
	let now = DateTime.fromISO("2025-01-01T00:00:00Z", { zone: "utc" });
	const store = new StateStore(join(dir, "state.sqlite"), () => now);
	return {
		store,
		advance: (s: number) => {
			now = now.plus({ seconds: s });
		},
	};
}

describe("kv", () => {
	test("get, set and incr", () => {
		const { store } = mk();
		expect(store.kvGet("a")).toBeNull();
		store.kvSet("a", "x");
		expect(store.kvGet("a")).toBe("x");
		expect(store.kvIncr("n")).toBe(1);
		expect(store.kvIncr("n", 2)).toBe(3);
		expect(store.kvGet("n")).toBe("3");
		store.kvDelete("a");
		expect(store.kvGet("a")).toBeNull();
	});
});

describe("outbox additions", () => {
	test("outboxPut can start a row later; outboxByIdem finds it", () => {
		const { store, advance } = mk();
		store.outboxPut("push", "k", { a: 1 }, { nextAt: "2025-01-01T01:00:00Z" });
		expect(store.outboxByIdem("k")?.nextAt).toBe("2025-01-01T01:00:00Z");
		expect(store.outboxByIdem("nope")).toBeNull();
		expect(store.outboxClaim(5)).toHaveLength(0);
		advance(3600);
		expect(store.outboxClaim(5)).toHaveLength(1);
	});

	test("recover marks interrupted push rows uncertain, other kinds not", () => {
		const { store } = mk();
		store.outboxPut("push", "p", {});
		store.outboxPut("notify", "n", {});
		store.outboxClaim(5);
		expect(recover(store, () => false).resetOutbox).toBe(2);
		expect(store.outboxByIdem("p")).toMatchObject({
			status: "pending",
			uncertain: true,
		});
		expect(store.outboxByIdem("n")).toMatchObject({
			status: "pending",
			uncertain: false,
		});
	});

	test("outboxAnnotate rewrites the payload; outboxMarkUncertain sets the flag", () => {
		const { store } = mk();
		store.outboxPut("push", "p", { a: 1 });
		const id = store.outboxByIdem("p")?.id as number;
		store.outboxAnnotate(id, { a: 1, remote_id: "7" });
		store.outboxMarkUncertain(id);
		expect(store.getOutbox(id)).toMatchObject({
			payload: { a: 1, remote_id: "7" },
			uncertain: true,
		});
	});

	test("inboxClaim can take only some sources", () => {
		const { store } = mk();
		store.inboxPut("telegram", "u1", {});
		store.inboxPut("schedule", "s1", {});
		expect(store.inboxClaim(10, ["telegram"]).map((r) => r.source)).toEqual([
			"telegram",
		]);
		expect(store.inboxClaim(10, []).length).toBe(0);
		expect(store.inboxClaim(10).map((r) => r.source)).toEqual(["schedule"]);
	});
});

describe("dispatcher outcomes", () => {
	test("OutboxRetryAt sets next_at; consumeTry false gives the try back", async () => {
		const { store } = mk();
		store.outboxPut("a", "k1", {});
		store.outboxPut("b", "k2", {});
		const d = new OutboxDispatcher(store, {
			a: async () => {
				throw new OutboxRetryAt("2025-01-01T00:05:00Z", "later");
			},
			b: async () => {
				throw new OutboxRetryAt("2025-01-01T00:01:00Z", "locked", {
					consumeTry: false,
				});
			},
		});
		await d.tick();
		expect(store.outboxByIdem("k1")).toMatchObject({
			status: "pending",
			tries: 1,
			nextAt: "2025-01-01T00:05:00Z",
			lastError: "later",
		});
		expect(store.outboxByIdem("k2")).toMatchObject({
			status: "pending",
			tries: 0,
			nextAt: "2025-01-01T00:01:00Z",
		});
	});

	test("OutboxGiveUp fails the row at once", async () => {
		const { store } = mk();
		store.outboxPut("a", "k1", {});
		const d = new OutboxDispatcher(store, {
			a: async () => {
				throw new OutboxGiveUp("no chat");
			},
		});
		await d.tick();
		expect(store.outboxByIdem("k1")).toMatchObject({
			status: "failed",
			tries: 1,
			lastError: "no chat",
		});
	});

	test("OutboxRetryAt that uses a try still stops at the try limit", async () => {
		const { store, advance } = mk();
		store.outboxPut("a", "k1", {});
		const d = new OutboxDispatcher(store, {
			a: async () => {
				throw new OutboxRetryAt("2025-01-01T00:00:00Z", "429");
			},
		});
		for (let i = 0; i < 10; i++) {
			await d.tick();
			advance(1);
		}
		expect(store.outboxByIdem("k1")).toMatchObject({
			status: "failed",
			tries: 8,
		});
	});
});
