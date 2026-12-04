import type { RunSpec } from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { MONTHLY_CAP_ERROR } from "../src/runner/runner.js";
import { callTool } from "../src/tools/registry.js";
import { DATA, ok, okScript, workflowEnv } from "./support/workflow-env.js";

type Env = ReturnType<typeof workflowEnv>;

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
const tool = (t: Env, name: string, args: unknown): Promise<any> =>
	callTool(t.ctx, name, args, "all");

const briefSpec = (budget: number): RunSpec => ({
	harness: "claude",
	skills: ["houseview"],
	prompt: "简报",
	scopes: ["portfolio"],
	output_schema: "brief_output",
	budget_usd: budget,
	wall_clock_sec: 60,
	codex_token_cap: 400_000,
});

/** Spend and workflows share one monthly calculation (plan 6 F3 with G). */
describe("workflow spend", () => {
	test("a step the monthly cap refuses fails the run; the push says the cap stopped it", async () => {
		// The first three steps (0.4 each) fit 1.3 together; after they cost
		// 0.3 each, book's 0.5 does not: 0.9 + 0.5 > 1.3. The workflow's own
		// budget (2.0) would have let it start.
		const t = workflowEnv(
			okScript({
				macro: [{ ...ok(DATA.macro), cost: 0.3 }],
				stock: [{ ...ok(DATA.stock), cost: 0.3 }],
				news: [{ ...ok(DATA.news), cost: 0.3 }],
			}),
		);
		t.writeConfig("limits", "version: 1\nmonthly_usd: 1.3\n");
		const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
		expect(await t.drive(runId)).toBe("failed");
		const book = t.stepJob(runId, "book");
		expect(book.status).toBe("failed");
		const [a] = t.state.listAttempts(book.id);
		expect(a?.error?.startsWith(MONTHLY_CAP_ERROR)).toBe(true);
		expect(a?.costUsd).toBeNull();
		expect(t.markers().map((m) => m.step)).not.toContain("book");
		expect(t.coordinator.get(runId)?.error).toContain(MONTHLY_CAP_ERROR);
		const titles = t.push.sent.map((p) => p.message.title);
		// the coordinator's push for the run, and the runner's once-a-day cap notice
		expect(titles).toContain("事件影响流程因本月花费上限停止");
		expect(titles).toContain("本月花费已到上限");
		const run = t.push.sent.find(
			(p) => p.message.title === "事件影响流程因本月花费上限停止",
		);
		expect(run?.message.body).toContain("book");
		expect(run?.message.body).toContain(MONTHLY_CAP_ERROR);
	});

	test("workflow_start counts what running attempts have reserved, as the runner's cap does", async () => {
		const t = workflowEnv(okScript());
		t.writeConfig("limits", "version: 1\nmonthly_usd: 2\n");
		// nothing spent, so the default estimate (1.5) fits 2 ...
		const brief = t.state.enqueueJob({
			kind: "brief",
			key: "brief:1",
			payload: { trigger: "manual" },
			maxAttempts: 1,
		});
		// ... until a running brief reserves 1 of it
		expect(t.runner.startRun(brief.id, briefSpec(1))).not.toBeNull();
		expect(t.runner.monthlyRoom().reserved.toNumber()).toBe(1);
		const before = t.state.listJobs().length;
		await expect(
			tool(t, "workflow_start", { name: "event_impact", args: {} }),
		).rejects.toThrow(/本月剩余额度 1\.00 美元.*1\.00 美元预留给运行中的任务/);
		expect(t.state.listJobs()).toHaveLength(before);
	});

	test("a workflow is one run in spend_summary and runs_list: its steps' cost, counted once", async () => {
		const t = workflowEnv(
			okScript({
				macro: [{ ...ok(DATA.macro), cost: 0.1 }],
				stock: [{ ...ok(DATA.stock), cost: 0.2 }],
				news: [{ ...ok(DATA.news), cost: 0.3 }],
				book: [{ ...ok(DATA.book), cost: 0.4 }],
			}),
		);
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{},
			"interactive",
		);
		expect(await t.drive(runId)).toBe("succeeded");
		expect(t.runner.monthlyRoom().spent.toFixed(2)).toBe("1.00");
		const s = await tool(t, "spend_summary", {});
		expect(s.total_usd.value).toBe("1.00");
		expect(s.runs.value).toBe(4);
		expect(Object.keys(s.by_kind)).toEqual(["workflow"]);
		expect(s.by_kind.workflow.value).toBe("1.00");
		const r = await tool(t, "runs_list", {});
		expect(r.runs).toHaveLength(1);
		expect(r.runs[0]).toMatchObject({
			job_id: runId,
			kind: "workflow",
			status: "succeeded",
			attempts: 4,
			cost_usd: "1.00",
		});
	});
});
