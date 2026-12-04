import type { Issue, ReconcileResult } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { expect, test } from "vitest";
import type { JobResult } from "../src/jobs/registry.js";
import { DAILY_CHAIN } from "../src/scheduler/system.js";
import { recover } from "../src/state/recover.js";
import { isoUtc } from "../src/time.js";
import { resolveRef } from "../src/tools/refs.js";
import { schedulerEnv } from "./support/scheduler-env.js";

const MORNING = `timezone: UTC
items:
  - id: morning
    kind: brief
    cron: "0 8 * * *"
`;

const keys = (rows: { eventKey: string }[]) => rows.map((r) => r.eventKey);

test("a daily 08:00 task is written to the inbox once", () => {
	const e = schedulerEnv({ files: { schedules: MORNING } });
	e.at("2026-12-03T07:58:00Z");
	expect(e.scheduler.tick()).toBe(0); // first tick only marks the time
	e.at("2026-12-03T07:59:00Z");
	expect(e.scheduler.tick()).toBe(0);
	e.at("2026-12-03T08:01:00Z");
	expect(e.scheduler.tick()).toBe(1);
	expect(e.scheduler.tick()).toBe(0); // same instant again
	e.at("2026-12-03T08:01:30Z");
	expect(e.scheduler.tick()).toBe(0);
	expect(keys(e.claim("schedule"))).toEqual(["morning@2026-12-03T08:00:00Z"]);
});

test("after 3 days down only the latest fire is caught up, inside its window", () => {
	const e = schedulerEnv({ files: { schedules: MORNING } });
	e.at("2026-12-03T07:00:00Z");
	e.scheduler.tick();
	e.at("2026-12-06T08:30:00Z"); // 30 min after the fire; window is 120
	e.scheduler.tick();
	expect(
		keys(e.claim("schedule")).filter((k) => k.startsWith("morning")),
	).toEqual(["morning@2026-12-06T08:00:00Z"]);
	expect(e.logLines().some((l) => l.task === "morning" && l.missed === 3)).toBe(
		true,
	);

	const late = schedulerEnv({
		files: {
			schedules: `${MORNING}    catchup_minutes: 10\n`,
		},
	});
	late.at("2026-12-03T07:00:00Z");
	late.scheduler.tick();
	late.at("2026-12-06T08:30:00Z");
	late.scheduler.tick();
	expect(
		keys(late.claim("schedule")).filter((k) => k.startsWith("morning")),
	).toEqual([]);
	expect(
		late.logLines().some((l) => l.task === "morning" && l.missed === 4),
	).toBe(true);
});

test("a schedule added by a config change first runs at its next fire", () => {
	const e = schedulerEnv({ start: "2026-12-03T07:00:00Z" });
	e.scheduler.tick();
	e.at("2026-12-03T08:30:00Z");
	// Added at 08:30: the 08:00 fire before it must not run.
	e.writeConfig("schedules", MORNING);
	e.at("2026-12-03T08:31:00Z");
	expect(e.scheduler.tick()).toBe(0);
	e.at("2026-12-04T08:00:10Z");
	expect(e.scheduler.tick()).toBe(1);
	expect(keys(e.claim("schedule"))).toEqual(["morning@2026-12-04T08:00:00Z"]);
});

test("event_scan fires only while event alerts are on", () => {
	const e = schedulerEnv();
	e.scheduler.tick();
	e.at("2026-12-03T07:16:00Z");
	e.scheduler.tick();
	expect(keys(e.claim("schedule"))).toEqual([]);
	e.writeConfig("push", "event_alerts:\n  enabled: true\n");
	e.at("2026-12-03T07:31:00Z");
	e.scheduler.tick();
	expect(keys(e.claim("schedule"))).toEqual([
		"sys:event_scan@2026-12-03T07:30:00Z",
	]);
});

test("a scheduled brief becomes one job and fails cleanly without a runner", async () => {
	const e = schedulerEnv({ files: { schedules: MORNING } });
	e.at("2026-12-03T07:59:00Z");
	e.scheduler.tick();
	e.at("2026-12-03T08:00:30Z");
	await e.scheduler.step();
	// A crash before inboxDone: the row is processed again, still one job.
	e.state.inboxPut("schedule", "morning@2026-12-03T08:00:00Z", {});
	const jobs = e.state.listJobs();
	expect(jobs.map((j) => [j.kind, j.status, j.maxAttempts])).toEqual([
		["brief", "failed", 1],
	]);
	expect(e.state.listAttempts(jobs[0]?.id as string)[0]?.error).toBe(
		"运行器未启用",
	);
	expect(jobs[0]?.payload).toMatchObject({
		trigger: "schedule",
		schedule_id: "morning",
		fire: "2026-12-03T08:00:00Z",
	});
});

test("with a runner, a scheduled brief is handed to it once", async () => {
	const e = schedulerEnv({ files: { schedules: MORNING }, runner: true });
	e.at("2026-12-03T07:59:00Z");
	e.scheduler.tick();
	e.at("2026-12-03T08:00:30Z");
	await e.scheduler.step();
	await e.scheduler.step();
	const runner = e.svc.runner as unknown as { started: string[] };
	expect(runner.started).toHaveLength(1);
	expect(e.state.listJobs()[0]?.status).toBe("succeeded");
});

test("daily chain: mock sync retries every 30 min, stops after the 7th try and says so", async () => {
	const ran: string[] = [];
	const ok = (kind: string) => async (): Promise<JobResult> => {
		ran.push(kind);
		return { status: "succeeded" };
	};
	let e: ReturnType<typeof schedulerEnv>;
	const missing = async (): Promise<JobResult> => {
		ran.push("sync.mock");
		return {
			status: "retry_at",
			at: isoUtc(e.now().plus({ minutes: 30 })),
			detail: "no close yet",
		};
	};
	e = schedulerEnv({
		start: "2026-12-03T23:00:00Z",
		scheduler: {
			jobs: {
				"sync.series": ok("sync.series"),
				"sync.events": ok("sync.events"),
				"sync.mock": missing,
				"reconcile.push": ok("reconcile.push"),
				"rules.eval": ok("rules.eval"),
			},
		},
	});
	e.scheduler.tick();
	e.at("2026-12-03T23:31:00Z"); // 18:31 ET
	await e.scheduler.step();
	await e.scheduler.step();
	await e.scheduler.step();
	expect(ran).toEqual(["sync.series", "sync.events", "sync.mock"]);
	const mock = e.state.listJobs().find((j) => j.kind === "sync.mock");
	expect(mock?.status).toBe("queued");
	expect(e.scheduler.notBefore(mock?.id as string)).toBe(
		"2026-12-04T00:01:00Z",
	);
	await e.scheduler.step(); // not yet due
	expect(ran.filter((k) => k === "sync.mock")).toHaveLength(1);
	for (let i = 1; i <= 6; i++) {
		e.at(isoUtc(e.now().plus({ minutes: 30 })));
		await e.scheduler.step();
	}
	expect(ran.filter((k) => k === "sync.mock")).toHaveLength(7);
	expect(e.state.getJob(mock?.id as string)?.status).toBe("failed");
	expect(e.state.listAttempts(mock?.id as string)).toHaveLength(7);
	expect(ran).not.toContain("reconcile.push");
	expect(e.push.sent.map((s) => s.message.kind)).toEqual(["system"]);
	expect(e.push.sent[0]?.message.body).toContain("收盘价一直没有到");
	// The steps are linked by parent_id.
	const jobs = e.state.listJobs();
	const byKind = new Map(jobs.map((j) => [j.kind, j]));
	expect(byKind.get("sync.events")?.parentId).toBe(
		byKind.get("sync.series")?.id,
	);
	expect(byKind.get("sync.mock")?.parentId).toBe(byKind.get("sync.events")?.id);
});

test("daily chain runs every step in order when each succeeds", async () => {
	const ran: string[] = [];
	const jobs = Object.fromEntries(
		DAILY_CHAIN.map((k) => [
			k,
			async (): Promise<JobResult> => {
				ran.push(k);
				return { status: "succeeded" };
			},
		]),
	);
	const e = schedulerEnv({
		start: "2026-12-03T23:00:00Z",
		scheduler: { jobs },
	});
	e.scheduler.tick();
	e.at("2026-12-03T23:30:05Z");
	for (let i = 0; i < 6; i++) await e.scheduler.step();
	expect(ran).toEqual([...DAILY_CHAIN]);
});

function rec(
	target: string,
	checkedAt: string,
	issues: Issue[],
): ReconcileResult {
	return { target, baseline: "2026-12-01", issues, checkedAt };
}
const ko = (delta: string): Issue => ({
	kind: "unit_mismatch",
	accountId: "acc-ibkr",
	symbol: "KO",
	expected: new Decimal(40),
	actual: new Decimal(40).plus(delta),
	delta: new Decimal(delta),
	hint: "split_without_activity",
});

test("reconcile.push pushes a difference once, and a new one again", async () => {
	const e = schedulerEnv();
	const ledger = e.ctx.ledger;
	ledger.appendReconcile(rec("2026-12-02", "2026-12-03T00:00:00Z", []));
	expect((await e.scheduler.runNow("reconcile.push", {})).status).toBe(
		"succeeded",
	);
	expect(e.push.sent).toEqual([]);

	ledger.appendReconcile(rec("2026-12-03", "2026-12-04T00:00:00Z", [ko("40")]));
	await e.scheduler.runNow("reconcile.push", {});
	expect(e.push.sent).toHaveLength(1);
	const m = e.push.sent[0]?.message as unknown as {
		kind: string;
		body: string;
		refs: { value: string; ref: string }[];
	};
	expect(m.kind).toBe("reconcile");
	expect(m.body).toContain("KO");
	expect(m.body).toContain("拆股");
	expect(m.refs.map((r) => r.value)).toEqual(["40", "80", "40"]);
	for (const r of m.refs)
		expect(String(resolveRef(e.ctx, r.ref))).toBe(r.value);
	expect(e.push.sent[0]?.o?.countsTowardCap).toBe(true);

	// Next day, the same difference: nothing new.
	ledger.appendReconcile(rec("2026-12-04", "2026-12-05T00:00:00Z", [ko("40")]));
	await e.scheduler.runNow("reconcile.push", {});
	expect(e.push.sent).toHaveLength(1);

	// A new one appears beside it: only the new one is pushed.
	const jnj: Issue = { ...ko("-2"), symbol: "JNJ", hint: null };
	ledger.appendReconcile(
		rec("2026-12-05", "2026-12-06T00:00:00Z", [ko("40"), jnj]),
	);
	await e.scheduler.runNow("reconcile.push", {});
	expect(e.push.sent).toHaveLength(2);
	expect(e.push.sent[1]?.message.body).toContain("JNJ");
	expect(e.push.sent[1]?.message.body).not.toContain("KO");
});

test("a sync.series run that adds rows queues a rules evaluation", async () => {
	const e = schedulerEnv({
		scheduler: {
			jobs: {
				"sync.series": async () => ({
					status: "succeeded",
					output: { results: [], added: 3 },
				}),
			},
		},
	});
	const r = await e.scheduler.runNow("sync.series", {});
	expect(r.status).toBe("succeeded");
	const rules = e.state.listJobs().filter((j) => j.kind === "rules.eval");
	expect(rules).toHaveLength(1);
	expect(rules[0]?.parentId).toBe(r.job_id);
});

test("jobs.run of an unknown kind is refused; a manual retry_at fails at once", async () => {
	const e = schedulerEnv({
		scheduler: {
			jobs: {
				"sync.mock": async () => ({
					status: "retry_at",
					at: "2026-12-03T08:00:00Z",
					detail: "no close yet",
				}),
			},
		},
	});
	await expect(e.scheduler.runNow("nope", {})).rejects.toThrow(/未知/);
	await expect(e.scheduler.runNow("brief", {})).rejects.toThrow(/运行器/);
	const r = await e.scheduler.runNow("sync.mock", {});
	expect(r.status).toBe("retry_at");
	expect(e.state.getJob(r.job_id)?.status).toBe("failed");
});

test("housekeeping is a Sunday 03:00 system task in the schedules zone", () => {
	const e = schedulerEnv({
		files: { schedules: "timezone: Asia/Shanghai\n" },
		start: "2026-12-05T18:00:00Z", // Sun 02:00 Shanghai
	});
	e.scheduler.tick();
	e.at("2026-12-05T19:00:30Z"); // Sun 03:00:30 Shanghai
	e.scheduler.tick();
	expect(keys(e.claim("schedule"))).toEqual([
		"sys:housekeeping@2026-12-05T19:00:00Z",
	]);
});

test("a chain step interrupted by a crash runs again after recovery, once", async () => {
	const ran: string[] = [];
	const e = schedulerEnv({
		start: "2026-12-03T23:00:00Z",
		scheduler: {
			jobs: {
				"sync.series": async () => {
					ran.push("sync.series");
					return { status: "succeeded" };
				},
			},
		},
	});
	e.scheduler.tick();
	e.at("2026-12-03T23:31:00Z");
	e.scheduler.tick();
	await e.scheduler.processInbox();
	const job = e.state.listJobs()[0];
	// The daemon died while running it: an attempt left running, no pid.
	e.state.beginJobRun(job?.id as string);
	const rep = recover(e.state, () => false);
	expect(rep.requeuedJobs).toEqual([job?.id]);
	await e.scheduler.runDue();
	expect(ran).toEqual(["sync.series"]);
	expect(e.state.getJob(job?.id as string)?.status).toBe("succeeded");
	expect(e.state.listJobs().map((j) => j.kind)).toEqual([
		"sync.series",
		"sync.events",
	]);
});
