import { WORKFLOW_INPUT_EXPIRY_HOURS } from "@houseview/protocol";
import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import { Coordinator } from "../src/orchestrator/coordinator.js";
import {
	WORKFLOW_EXPIRED_ERROR,
	WORKFLOW_WAITING,
} from "../src/orchestrator/workflow.js";
import { RESTART_ERROR } from "../src/runner/runner.js";
import { recover } from "../src/state/recover.js";
import { callTool } from "../src/tools/registry.js";
import {
	DATA,
	ok,
	okScript,
	type Round,
	until,
	workflowEnv,
} from "./support/workflow-env.js";

const ask = (id: string, text: string): Round => ({
	output: {
		status: "needs_input",
		questions: [{ id, text, why: "事件里没有写" }],
	},
});

type Env = ReturnType<typeof workflowEnv>;

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
const tool = (t: Env, name: string, args: unknown): Promise<any> =>
	callTool(t.ctx, name, args, "all");

const T0 = "2026-12-03T07:00:00Z";
/** `h` hours (and `s` seconds) after T0, as the env's clock wants it. */
const after = (h: number, s = 0) =>
	DateTime.fromISO(T0, { zone: "utc" })
		.plus({ hours: h, seconds: s })
		.toUTC()
		.toISO({ suppressMilliseconds: true }) as string;

async function start(t: Env) {
	const r = await tool(t, "workflow_start", {
		name: "event_impact",
		args: { symbols: ["NVDA"], event: "NVDA 财报" },
	});
	return r.run_id as string;
}

const expiryPushes = (t: Env) =>
	t.push.sent.filter((p) => p.key.startsWith("workflow-expired:"));

const answer = (t: Env, runId: string, id = "q1") =>
	tool(t, "workflow_answer", {
		run_id: runId,
		step: "stock",
		answers: [{ id, text: "2026 财年第三季度" }],
	});

/** What a daemon restart does to the state database, then the new daemon's start. */
function restart(t: Env, old: Coordinator): Coordinator {
	old.close();
	recover(t.state, () => false);
	t.runner.start();
	const fresh = new Coordinator(t.svc, t.runner);
	t.svc.workflows = fresh;
	fresh.start();
	return fresh;
}

describe(`needs_input expires after ${WORKFLOW_INPUT_EXPIRY_HOURS} h (owner decision 2026-12-04)`, () => {
	test("expires at 24 h and not before; one push even when the check runs twice; a late answer is refused", async () => {
		const t = workflowEnv(
			okScript({
				stock: [ask("q1", "说的是哪个季度的财报？"), ok(DATA.stock)],
			}),
			{ start: T0 },
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		expect(t.state.kvGet(`${WORKFLOW_WAITING}${runId}`)).toBe(T0);

		t.at(after(WORKFLOW_INPUT_EXPIRY_HOURS, -1));
		expect(t.coordinator.expireWaiting()).toBe(0);
		expect(t.status(runId)).toBe("needs_input");
		expect(t.push.sent).toHaveLength(0);

		t.at(after(WORKFLOW_INPUT_EXPIRY_HOURS));
		// the periodic check: the scheduler's tick
		await t.scheduler.step();
		expect(t.status(runId)).toBe("failed");
		expect(t.state.getJob(runId)?.status).toBe("failed");
		expect(t.stepJob(runId, "stock").status).toBe("cancelled");
		expect(t.stepJob(runId, "book").status).toBe("cancelled");
		expect(t.state.kvGet(`${WORKFLOW_WAITING}${runId}`)).toBeNull();
		const w = await tool(t, "workflow_wait", { run_id: runId, timeout_sec: 1 });
		expect(w.status).toBe("failed");
		expect(w.error).toContain(WORKFLOW_EXPIRED_ERROR);
		expect(w.error).toContain("stock");

		expect(t.coordinator.expireWaiting()).toBe(0);
		await t.scheduler.step();
		const pushes = expiryPushes(t);
		expect(pushes).toHaveLength(1);
		expect(t.push.sent).toHaveLength(1);
		expect(pushes[0]?.key).toBe(`workflow-expired:${runId}`);
		expect(pushes[0]?.o).toEqual({ jobId: runId });
		expect(pushes[0]?.message).toEqual({
			kind: "system",
			title: "事件影响流程等回答超时，已停止",
			body: `事件影响流程（事件「NVDA 财报」，标的 NVDA，编号 ${runId.slice(0, 8)}）有问题在等你回答，24 小时没有回答，已经停止，不会自动重跑。要继续，请在对话里让 Houseview 重新跑一次这个流程，再回答它的问题。`,
		});

		await expect(answer(t, runId)).rejects.toThrow(
			/等回答超过 24 小时，已经过期停止，不能再回答。要继续，请用 workflow_start 重新启动/,
		);
		expect(t.markers().filter((m) => m.step === "stock")).toHaveLength(1);
	});

	test("an answer arriving after 24 h, before the periodic check, is refused and the run expires", async () => {
		const t = workflowEnv(
			okScript({ stock: [ask("q1", "哪个季度？"), ok(DATA.stock)] }),
			{ start: T0 },
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		t.at(after(WORKFLOW_INPUT_EXPIRY_HOURS, 30));
		await expect(answer(t, runId)).rejects.toThrow(/已经过期停止/);
		expect(t.status(runId)).toBe("failed");
		expect(expiryPushes(t)).toHaveLength(1);
		expect(t.markers().filter((m) => m.step === "stock")).toHaveLength(1);
	});

	test("expiry stops running steps and releases what the runner reserved for them", async () => {
		const t = workflowEnv(
			okScript({
				stock: [ask("q1", "哪个季度？")],
				macro: [{ ...ok(DATA.macro), sleep_ms: 20_000 }],
			}),
			{ start: T0 },
		);
		const runId = await start(t);
		await t.dispatcher.tick();
		await until(() => t.status(runId) === "needs_input");
		const macro = t.stepJob(runId, "macro");
		const [running] = t.state.listAttempts(macro.id);
		expect(running?.status).toBe("running");
		expect(t.runner.monthlyRoom().reserved.toNumber()).toBeGreaterThan(0);
		expect(t.runner.reservedFor(running?.id ?? "")).toBeGreaterThan(0);

		t.at(after(WORKFLOW_INPUT_EXPIRY_HOURS));
		expect(t.coordinator.expireWaiting()).toBe(1);
		await t.runner.idle();
		expect(t.runner.monthlyRoom().reserved.toNumber()).toBe(0);
		expect(t.state.listAttempts(macro.id)[0]?.status).toBe("failed");
		expect(t.state.listAttempts(macro.id)[0]?.error).toContain(
			WORKFLOW_EXPIRED_ERROR,
		);
		expect(t.state.getJob(runId)?.status).toBe("failed");
		expect(t.state.listRunningAttempts()).toHaveLength(0);
		expect(expiryPushes(t)).toHaveLength(1);
	});

	test("an answered workflow never expires; a new question starts a new 24 h", async () => {
		const t = workflowEnv(
			okScript({
				stock: [
					ask("q1", "哪个季度？"),
					ask("q2", "哪个市场？"),
					ok(DATA.stock),
				],
			}),
			{ start: T0 },
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		t.at(after(23));
		await answer(t, runId);
		expect(await t.drive(runId)).toBe("needs_input");
		// asked again at +23 h: due at +47 h, not +24 h
		expect(t.state.kvGet(`${WORKFLOW_WAITING}${runId}`)).toBe(after(23));
		t.at(after(46));
		expect(t.coordinator.expireWaiting()).toBe(0);
		await answer(t, runId, "q2");
		expect(t.state.kvGet(`${WORKFLOW_WAITING}${runId}`)).toBeNull();
		expect(await t.drive(runId)).toBe("succeeded");
		t.at(after(24 * 5));
		expect(t.coordinator.expireWaiting()).toBe(0);
		expect(t.status(runId)).toBe("succeeded");
		expect(t.push.sent).toHaveLength(0);
	});

	test("restart after the deadline: one expiry push (not the restart one), also on a second start; the answer is refused", async () => {
		const t = workflowEnv(
			okScript({ stock: [ask("q1", "哪个季度？"), ok(DATA.stock)] }),
			{ start: T0 },
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		// the daemon was down across the deadline
		t.at(after(30));
		const fresh = restart(t, t.coordinator);
		expect(t.state.getJob(runId)?.status).toBe("failed");
		expect(t.push.sent).toHaveLength(1);
		expect(expiryPushes(t)).toHaveLength(1);
		expect(
			t.push.sent.some((p) => p.message.body.includes(RESTART_ERROR)),
		).toBe(false);
		expect(t.state.kvGet(`${WORKFLOW_WAITING}${runId}`)).toBeNull();

		// another restart, and the periodic check: nothing more
		const again = restart(t, fresh);
		expect(again.expireWaiting()).toBe(0);
		expect(t.push.sent).toHaveLength(1);

		await expect(answer(t, runId)).rejects.toThrow(/已经过期停止/);
		const w = await tool(t, "workflow_wait", { run_id: runId, timeout_sec: 1 });
		expect(w.status).toBe("failed");
		expect(w.error).toContain(WORKFLOW_EXPIRED_ERROR);
		again.close();
	});

	test("a crash after the expiry but before its marker went: the next start pushes the same message, which the outbox drops", async () => {
		const t = workflowEnv(
			okScript({ stock: [ask("q1", "哪个季度？"), ok(DATA.stock)] }),
			{ start: T0 },
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		t.at(after(WORKFLOW_INPUT_EXPIRY_HOURS));
		expect(t.coordinator.expireWaiting()).toBe(1);
		expect(expiryPushes(t)).toHaveLength(1);
		// as if the process died between queueing the push and removing the marker
		t.state.kvSet(`${WORKFLOW_WAITING}${runId}`, T0);
		t.at(after(WORKFLOW_INPUT_EXPIRY_HOURS + 1));
		const fresh = restart(t, t.coordinator);
		expect(t.state.kvGet(`${WORKFLOW_WAITING}${runId}`)).toBeNull();
		// same key and text: FakePush, like the outbox, drops it
		expect(t.push.sent).toHaveLength(1);
		await expect(answer(t, runId)).rejects.toThrow(/已经过期停止/);
		fresh.close();
	});

	test("restart before the deadline: the restart push only, and no expiry later", async () => {
		const t = workflowEnv(
			okScript({ stock: [ask("q1", "哪个季度？"), ok(DATA.stock)] }),
			{ start: T0 },
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		t.at(after(2));
		const fresh = restart(t, t.coordinator);
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.key).toBe(`run-failed:${runId}`);
		expect(t.push.sent[0]?.message.body).toContain(RESTART_ERROR);
		expect(t.state.kvGet(`${WORKFLOW_WAITING}${runId}`)).toBeNull();
		t.at(after(30));
		expect(fresh.expireWaiting()).toBe(0);
		expect(t.push.sent).toHaveLength(1);
		await expect(answer(t, runId)).rejects.toThrow(/不在运行/);
		fresh.close();
	});

	test("a scheduled run's question fails it at once and leaves no waiting marker", async () => {
		const t = workflowEnv(okScript({ stock: [ask("q1", "哪个季度？")] }), {
			start: T0,
		});
		const job = t.state.enqueueJob({
			kind: "workflow",
			key: "sched:wf:expiry",
			payload: {
				trigger: "schedule",
				args: { workflow: "event_impact", prompt_note: "NVDA 财报" },
			},
			maxAttempts: 1,
		});
		t.runner.startJob(job);
		expect(await t.drive(job.id)).toBe("failed");
		expect(t.state.kvList(WORKFLOW_WAITING)).toHaveLength(0);
		t.at(after(48));
		expect(t.coordinator.expireWaiting()).toBe(0);
		expect(expiryPushes(t)).toHaveLength(0);
	});
});
