import { join } from "node:path";
import { RPC_ERR } from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import {
	Coordinator,
	MAX_INPUT_ROUNDS,
} from "../src/orchestrator/coordinator.js";
import { callTool } from "../src/tools/registry.js";
import {
	DATA,
	ok,
	okScript,
	type Round,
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

async function start(
	t: Env,
	args: unknown = { symbols: ["NVDA"], event: "NVDA 财报" },
) {
	const r = await tool(t, "workflow_start", { name: "event_impact", args });
	return r.run_id as string;
}

describe("needs_input and resume (plan 6 G2)", () => {
	test("a step's question reaches workflow_wait; the answer resumes the same session with a new token", async () => {
		const t = workflowEnv(
			okScript({
				stock: [ask("q1", "说的是哪个季度的财报？"), ok(DATA.stock)],
			}),
		);
		const runId = await start(t);
		// workflow_wait blocks on the coordinator's events until the question arrives
		const waiting = tool(t, "workflow_wait", {
			run_id: runId,
			timeout_sec: 60,
		});
		expect(await t.drive(runId)).toBe("needs_input");
		const w = await waiting;
		expect(w.status).toBe("needs_input");
		expect(w.questions).toEqual([
			{
				step: "stock",
				id: "q1",
				text: "说的是哪个季度的财报？",
				why: "事件里没有写",
			},
		]);
		expect(w.steps.find((s: { id: string }) => s.id === "stock").status).toBe(
			"needs_input",
		);
		// the other steps went on; book waits for stock
		expect(t.stepJob(runId, "macro").status).toBe("succeeded");
		expect(t.state.listAttempts(t.stepJob(runId, "book").id)).toHaveLength(0);
		expect(t.stepJob(runId, "stock").status).toBe("queued");

		const first = t.markers().find((m) => m.step === "stock");
		const firstToken: string = first.mcp.env.HOUSEVIEW_TOKEN;
		expect(t.state.verifyToken(firstToken)).toBeNull();
		const [a1] = t.state.listAttempts(t.stepJob(runId, "stock").id);
		expect(a1?.sessionId).toBe("sess-stock-1");

		const ans = await tool(t, "workflow_answer", {
			run_id: runId,
			step: "stock",
			answers: [{ id: "q1", text: "2026 财年第三季度" }],
		});
		expect(ans.status).toBe("running");
		expect(await t.drive(runId)).toBe("succeeded");

		const stockRuns = t.markers().filter((m) => m.step === "stock");
		expect(stockRuns).toHaveLength(2);
		const resumed = stockRuns[1];
		expect(resumed.args[resumed.args.indexOf("--resume") + 1]).toBe(
			"sess-stock-1",
		);
		expect(resumed.prompt).toContain("2026 财年第三季度");
		expect(resumed.prompt).toContain("说的是哪个季度的财报？");
		// resumed where the session lives: the first attempt's work dir
		expect(resumed.cwd).toBe(
			join(t.home, "runs", t.stepJob(runId, "stock").id, "work-1"),
		);
		const secondToken: string = resumed.mcp.env.HOUSEVIEW_TOKEN;
		expect(secondToken).not.toBe(firstToken);
		const attempts = t.state.listAttempts(t.stepJob(runId, "stock").id);
		expect(attempts.map((a) => a.status)).toEqual(["succeeded", "succeeded"]);
		expect(attempts[0]?.tokenId).not.toBe(attempts[1]?.tokenId);
		// book ran after the answer, on stock's second answer
		const book = t.markers().find((m) => m.step === "book");
		expect(book.prompt).toContain("NVDA 财报后上涨");

		const done = await tool(t, "workflow_wait", {
			run_id: runId,
			timeout_sec: 1,
		});
		expect(done.status).toBe("succeeded");
		expect(done.result.steps.map((s: { id: string }) => s.id)).toEqual([
			"macro",
			"stock",
			"news",
			"book",
		]);
		expect(done.questions).toBeUndefined();
	});

	test(`a step may ask ${MAX_INPUT_ROUNDS} rounds; the third question fails it`, async () => {
		const t = workflowEnv(
			okScript({
				news: [
					ask("q1", "哪家公司？"),
					ask("q2", "哪一天？"),
					ask("q3", "哪个市场？"),
				],
			}),
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		await tool(t, "workflow_answer", {
			run_id: runId,
			step: "news",
			answers: [{ id: "q1", text: "NVDA" }],
		});
		expect(await t.drive(runId)).toBe("needs_input");
		const w = await tool(t, "workflow_wait", { run_id: runId, timeout_sec: 1 });
		expect(w.questions.map((q: { id: string }) => q.id)).toEqual(["q2"]);
		await tool(t, "workflow_answer", {
			run_id: runId,
			step: "news",
			answers: [{ id: "q2", text: "昨天" }],
		});
		expect(await t.drive(runId)).toBe("failed");
		expect(t.markers().filter((m) => m.step === "news")).toHaveLength(3);
		expect(t.stepJob(runId, "news").status).toBe("failed");
		const f = await tool(t, "workflow_wait", { run_id: runId, timeout_sec: 1 });
		expect(f.status).toBe("failed");
		expect(f.error).toContain("已经追问 2 轮");
		expect(f.error).toContain("哪个市场？");
		expect(t.stepJob(runId, "book").status).toBe("cancelled");
		expect(t.push.sent).toHaveLength(0); // interactive: the main agent tells the user
		await expect(
			tool(t, "workflow_answer", {
				run_id: runId,
				step: "news",
				answers: [{ id: "q3", text: "美股" }],
			}),
		).rejects.toThrow(/已经结束/);
	});

	test("a scheduled workflow whose step asks fails and pushes what was missing", async () => {
		const t = workflowEnv(
			okScript({ stock: [ask("q1", "说的是哪个季度的财报？")] }),
		);
		const job = t.state.enqueueJob({
			kind: "workflow",
			key: "sched:wf:ask",
			payload: {
				trigger: "schedule",
				schedule_id: "impact",
				fire: "2026-12-03T07:00:00Z",
				args: { workflow: "event_impact", prompt_note: "NVDA 财报" },
			},
			maxAttempts: 1,
		});
		t.runner.startJob(job);
		expect(await t.drive(job.id)).toBe("failed");
		expect(t.stepJob(job.id, "stock").status).toBe("failed");
		expect(t.markers().filter((m) => m.step === "stock")).toHaveLength(1);
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message.kind).toBe("system");
		expect(t.push.sent[0]?.message.body).toBe(
			"事件影响（event_impact）缺少信息：说的是哪个季度的财报？，已停止。",
		);
	});

	test("answers are checked: only a waiting step, only its questions", async () => {
		const t = workflowEnv(
			okScript({ stock: [ask("q1", "哪个季度？"), ok(DATA.stock)] }),
		);
		const runId = await start(t);
		expect(await t.drive(runId)).toBe("needs_input");
		await expect(
			tool(t, "workflow_answer", {
				run_id: runId,
				step: "macro",
				answers: [{ id: "q1", text: "x" }],
			}),
		).rejects.toThrow(/没有在等回答/);
		await expect(
			tool(t, "workflow_answer", {
				run_id: runId,
				step: "stock",
				answers: [{ id: "q9", text: "x" }],
			}),
		).rejects.toThrow(/没有这些问题：q9/);
		await expect(
			tool(t, "workflow_answer", {
				run_id: runId,
				step: "nope",
				answers: [{ id: "q1", text: "x" }],
			}),
		).rejects.toThrow(/没有步骤 nope/);
		await expect(
			tool(t, "workflow_wait", { run_id: "no-such-run", timeout_sec: 1 }),
		).rejects.toThrow(/没有流程运行/);
	});

	test("workflow_wait returns running after its timeout, and a past run from its files", async () => {
		const t = workflowEnv(
			okScript({ macro: [{ ...ok(DATA.macro), sleep_ms: 2500 }] }),
		);
		const runId = await start(t);
		await t.dispatcher.tick();
		const t0 = Date.now();
		const w = await tool(t, "workflow_wait", { run_id: runId, timeout_sec: 1 });
		expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
		expect(w.status).toBe("running");
		expect(await t.drive(runId)).toBe("succeeded");
		// another daemon process: no run in memory, answered from runs/<id>/
		const fresh = new Coordinator(t.svc, t.runner);
		t.svc.workflows = fresh;
		const past = await tool(t, "workflow_wait", {
			run_id: runId,
			timeout_sec: 1,
		});
		expect(past.status).toBe("succeeded");
		expect(past.result.steps).toHaveLength(4);
		expect(past.steps).toHaveLength(4);
		fresh.close();
	});

	test("workflow_start: the estimate is returned, and refused over this month's remaining cap", async () => {
		const t = workflowEnv(okScript());
		const r = await tool(t, "workflow_start", {
			name: "event_impact",
			args: {},
		});
		expect(r).toMatchObject({
			estimated_usd: "1.50",
			basis: "default",
			label: "估算",
		});
		await t.drive(r.run_id);
		// history now: the run's four steps at 0.0123 each
		const r2 = await tool(t, "workflow_start", {
			name: "event_impact",
			args: {},
		});
		expect(r2).toMatchObject({ estimated_usd: "0.05", basis: "history" });
		await t.drive(r2.run_id);

		t.writeConfig("limits", "version: 1\nmonthly_usd: 0.07\n");
		const before = t.state.listJobs().length;
		await expect(
			tool(t, "workflow_start", { name: "event_impact", args: {} }),
		).rejects.toThrow(/超过本月剩余额度 0\.0[0-9] 美元/);
		expect(t.state.listJobs()).toHaveLength(before);
	});

	test("the workflow tools refuse any token caller (-32002)", async () => {
		const t = workflowEnv(okScript());
		const tok = t.state.issueToken({
			scopes: ["portfolio", "news"],
			ttlSec: 600,
		});
		const info = t.state.verifyToken(tok);
		if (!info) throw new Error("no token");
		for (const [name, args] of [
			["workflow_start", { name: "event_impact", args: {} }],
			["workflow_wait", { run_id: "x" }],
			[
				"workflow_answer",
				{ run_id: "x", step: "stock", answers: [{ id: "q", text: "a" }] },
			],
		] as const)
			await expect(
				callTool(t.ctx, name, args, info.scopes, { token: info }),
			).rejects.toMatchObject({ rpcCode: RPC_ERR.forbidden });
		expect(t.state.listJobs()).toHaveLength(0);
	});
});
