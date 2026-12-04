import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	RPC_ERR,
	RUN_OUTPUT_SCHEMAS,
	TOOL_SPECS,
	zStepOutput,
} from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { Coordinator } from "../src/orchestrator/coordinator.js";
import {
	loadWorkflow,
	parseWorkflow,
	WORKFLOW_STEP_KIND,
	type WorkflowDef,
} from "../src/orchestrator/workflow.js";
import { callTool } from "../src/tools/registry.js";
import {
	DATA,
	ok,
	okScript,
	PLUGIN,
	until,
	workflowEnv,
} from "./support/workflow-env.js";

/** The shipped event_impact with every step's budget and wall clock replaced. */
function eventImpact(o: {
	budget?: number;
	step?: number;
	wall?: Record<string, number>;
}): WorkflowDef {
	const d = loadWorkflow("event_impact");
	return {
		...d,
		...(o.budget !== undefined ? { budget_usd: o.budget } : {}),
		steps: d.steps.map((s) => ({
			...s,
			...(o.step !== undefined ? { budget_usd: o.step } : {}),
			...(o.wall?.[s.id] !== undefined ? { wall_clock_sec: o.wall[s.id] } : {}),
		})),
	};
}

describe("workflow definitions (plan 6 G1)", () => {
	test("event_impact loads: three independent steps, then book on their data", () => {
		const d = loadWorkflow("event_impact");
		expect(d.steps.map((s) => [s.id, s.inputs ?? []])).toEqual([
			["macro", []],
			["stock", []],
			["news", []],
			["book", ["macro", "stock", "news"]],
		]);
		const scope = Object.fromEntries(d.steps.map((s) => [s.id, s.scope]));
		expect(scope.book).toEqual(["portfolio"]);
		expect(scope.news).toEqual(["news"]);
		expect(scope.macro).not.toContain("portfolio");
		expect(scope.stock).not.toContain("portfolio");
		// the steps fit the run's budget together
		const sum = d.steps.reduce((a, s) => a + (s.budget_usd ?? 1), 0);
		expect(sum).toBeLessThanOrEqual(d.budget_usd);
	});

	test("every step skill exists and names only tools its scope allows", () => {
		for (const s of loadWorkflow("event_impact").steps) {
			const body = readFileSync(
				join(PLUGIN, "skills", s.skill, "SKILL.md"),
				"utf8",
			);
			expect(body).toContain("disable-model-invocation: true");
			const named = TOOL_SPECS.filter((t) => body.includes(`\`${t.name}\``));
			expect(named.length, s.skill).toBeGreaterThan(0);
			for (const t of named)
				expect(s.scope, `${s.skill}: ${t.name}`).toContain(t.scope);
		}
	});

	test("loading refuses main-only scopes, forward inputs, duplicates and a brief output", () => {
		const base = (steps: string) =>
			`name: event_impact\ntitle: x\nmax_depth: 2\nbudget_usd: 1\nsteps:\n${steps}`;
		expect(() =>
			parseWorkflow(
				base("  - {id: a, skill: s, scope: [config], output: macro_step}\n"),
			),
		).toThrow(/不合法/);
		expect(() =>
			parseWorkflow(
				base(
					"  - {id: a, skill: s, scope: [news], inputs: [b], output: macro_step}\n  - {id: b, skill: s, scope: [news], output: macro_step}\n",
				),
			),
		).toThrow(/不是它前面的步骤/);
		expect(() =>
			parseWorkflow(
				base(
					"  - {id: a, skill: s, scope: [news], output: macro_step}\n  - {id: a, skill: s, scope: [news], output: macro_step}\n",
				),
			),
		).toThrow(/重复/);
		expect(() =>
			parseWorkflow(
				base("  - {id: a, skill: s, scope: [news], output: brief_output}\n"),
			),
		).toThrow(/步骤 schema/);
		expect(() =>
			parseWorkflow(
				base(
					"  - {id: a, skill: s, scope: [news], output: macro_step}\n",
				).replace("max_depth: 2", "max_depth: 3"),
			),
		).toThrow(/不合法/);
	});

	test("step output schemas: root is an object; status decides the required fields", () => {
		for (const k of [
			"macro_step",
			"stock_step",
			"news_step",
			"book_step",
		] as const) {
			const js = z.toJSONSchema(RUN_OUTPUT_SCHEMAS[k], { io: "output" }) as {
				type?: string;
			};
			expect(js.type, k).toBe("object");
		}
		const s = RUN_OUTPUT_SCHEMAS.macro_step;
		expect(
			s.safeParse({ status: "ok", data: DATA.macro, claims: [] }).success,
		).toBe(true);
		expect(s.safeParse({ status: "ok", claims: [] }).success).toBe(false);
		expect(s.safeParse({ status: "needs_input" }).success).toBe(false);
		expect(s.safeParse({ status: "failed", reason: "没有数据" }).success).toBe(
			true,
		);
		expect(
			zStepOutput.parse({
				status: "needs_input",
				questions: [{ id: "q1", text: "哪个事件？", why: "没写" }],
			}).status,
		).toBe("needs_input");
	});
});

describe("Coordinator (plan 6 G1)", () => {
	test("macro, stock and news run in parallel; book starts after all three, with only their data", async () => {
		const t = workflowEnv(
			okScript({
				macro: [{ ...ok(DATA.macro), sleep_ms: 300 }],
				stock: [{ ...ok(DATA.stock), sleep_ms: 300 }],
				news: [
					{
						...ok(DATA.news),
						sleep_ms: 300,
						text: "新闻原文：RAW-NEWS-BODY-7731 公司宣布……",
					},
				],
			}),
		);
		t.at("2026-12-03T07:00:00Z");
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{ symbols: ["NVDA"], event: "NVDA 财报" },
			"interactive",
		);
		await t.dispatcher.tick();
		// three harness processes at once, book not even started
		expect(t.runner.running()).toHaveLength(3);
		expect(t.state.listAttempts(t.stepJob(runId, "book").id)).toHaveLength(0);
		t.at("2026-12-03T07:01:00Z");
		expect(await t.drive(runId)).toBe("succeeded");

		const att = (s: string) => {
			const a = t.state.listAttempts(t.stepJob(runId, s).id);
			expect(a).toHaveLength(1);
			return a[0] as NonNullable<(typeof a)[0]>;
		};
		const book = att("book");
		for (const s of ["macro", "stock", "news"]) {
			expect(att(s).startedAt < book.startedAt, s).toBe(true);
			expect((att(s).endedAt as string) <= book.startedAt, s).toBe(true);
		}

		const runs = t.markers();
		expect(runs.map((m) => m.step).sort()).toEqual(
			["book", "macro", "news", "stock"].sort(),
		);
		const bookRun = runs.find((m) => m.step === "book");
		// book sees the three steps' data as JSON and nothing of their conversations
		expect(bookRun.prompt).toContain(
			JSON.stringify(DATA.news, null, 2).split("\n")[1],
		);
		expect(bookRun.prompt).toContain("利率维持高位");
		expect(bookRun.prompt).toContain("NVDA 财报后上涨");
		expect(bookRun.prompt).not.toContain("RAW-NEWS-BODY-7731");
		// book's token: portfolio only
		const allowed = (m: { args: string[] }) =>
			(m.args[m.args.indexOf("--allowedTools") + 1] as string).split(",");
		expect(allowed(bookRun).sort()).toEqual(
			TOOL_SPECS.filter((x) => x.scope === "portfolio")
				.map((x) => `mcp__houseview__${x.name}`)
				.sort(),
		);
		const spawn = t.state
			.outboxList("spawn")
			.find((r) => r.jobId === t.stepJob(runId, "book").id);
		expect(
			(spawn?.payload as { spec?: { scopes: string[] } } | undefined)?.spec
				?.scopes,
		).toEqual(["portfolio"]);
		// skills: the rules plus the step's own
		expect(
			bookRun.args[bookRun.args.indexOf("--append-system-prompt") + 1],
		).toContain("对组合的影响");

		// the parent job holds the result; step jobs are its children
		expect(t.state.getJob(runId)).toMatchObject({
			kind: "workflow",
			status: "succeeded",
		});
		for (const c of t.state.listChildJobs(runId)) {
			expect(c.kind).toBe(WORKFLOW_STEP_KIND);
			expect(c.status).toBe("succeeded");
		}
		const result = JSON.parse(
			readFileSync(join(t.home, "runs", runId, "result.json"), "utf8"),
		);
		expect(result.steps.map((s: { id: string }) => s.id)).toEqual([
			"macro",
			"stock",
			"news",
			"book",
		]);
		expect(result.steps[3].data).toEqual(DATA.book);
		const wf = JSON.parse(
			readFileSync(join(t.home, "runs", runId, "workflow.json"), "utf8"),
		);
		expect(wf.status).toBe("succeeded");
		// interactive: nothing pushed
		expect(t.push.sent).toHaveLength(0);
	});

	test("the news step's token cannot read the portfolio (-32002)", async () => {
		const t = workflowEnv(
			okScript({ news: [{ ...ok(DATA.news), sleep_ms: 2000 }] }),
		);
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{},
			"interactive",
		);
		await t.dispatcher.tick();
		await until(() => t.markers().some((m) => m.step === "news"));
		const news = t.markers().find((m) => m.step === "news");
		const info = t.state.verifyToken(news.mcp.env.HOUSEVIEW_TOKEN);
		expect(info?.scopes).toEqual(["news"]);
		if (!info) throw new Error("no token");
		await expect(
			callTool(t.ctx, "portfolio_get", {}, info.scopes, { token: info }),
		).rejects.toMatchObject({ rpcCode: RPC_ERR.forbidden });
		// the main-only workflow tools are not reachable either
		await expect(
			callTool(t.ctx, "push_test", {}, info.scopes, { token: info }),
		).rejects.toMatchObject({ rpcCode: RPC_ERR.forbidden });
		expect(await t.drive(runId)).toBe("succeeded");
		// the step's token died with its attempt
		expect(t.state.verifyToken(news.mcp.env.HOUSEVIEW_TOKEN)).toBeNull();
	});

	test("budget: steps spending 0.8 each against 2.0 stop after the third; book never starts", async () => {
		const spend = (data: unknown) => ({ ...ok(data), cost: 0.8 });
		const t = workflowEnv(
			okScript({
				macro: [spend(DATA.macro)],
				stock: [spend(DATA.stock)],
				news: [spend(DATA.news)],
				book: [spend(DATA.book)],
			}),
			{ defs: { event_impact: eventImpact({ budget: 2.0, step: 0.5 }) } },
		);
		const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
		expect(await t.drive(runId)).toBe("failed");
		expect(t.state.listAttempts(t.stepJob(runId, "book").id)).toHaveLength(0);
		expect(t.stepJob(runId, "book").status).toBe("cancelled");
		expect(t.state.getJob(runId)?.status).toBe("failed");
		const err = t.state.listAttempts(runId)[0]?.error ?? "";
		expect(err).toContain("预算不够");
		expect(err).toContain("2.40");
		expect(t.markers().map((m) => m.step)).not.toContain("book");
		// scheduled: one failure push, none per step
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message.kind).toBe("system");
		expect(t.push.sent[0]?.message.body).toContain("预算不够");
	});

	test("budget is reserved for running steps: a step that would not fit is never started", async () => {
		const t = workflowEnv(okScript(), {
			defs: { event_impact: eventImpact({ budget: 1.0, step: 0.4 }) },
		});
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{},
			"interactive",
		);
		// 0.4 + 0.4 fit, a third 0.4 would not: the run stops before spawning it
		expect(t.status(runId)).toBe("failed");
		expect(t.state.listAttempts(t.stepJob(runId, "news").id)).toHaveLength(0);
		await t.dispatcher.tick();
		await t.runner.idle();
		expect(t.markers()).toHaveLength(0); // the two started ones were stopped before spawning
		for (const s of ["macro", "stock"])
			expect(t.state.listAttempts(t.stepJob(runId, s).id)[0]).toMatchObject({
				status: "failed",
				costUsd: null,
			});
	});

	test("a step that times out fails the run; its late answer is dropped, the other steps stopped", async () => {
		const t = workflowEnv(
			okScript({
				// answers when killed: a late output from an ended attempt
				news: [{ ...ok(DATA.news), sleep_ms: 10_000, trap_term: true }],
				macro: [{ ...ok(DATA.macro), sleep_ms: 10_000, trap_term: true }],
			}),
			{ defs: { event_impact: eventImpact({ wall: { news: 1 } }) } },
		);
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{},
			"interactive",
		);
		expect(await t.drive(runId)).toBe("failed");
		const news = t.stepJob(runId, "news");
		const [na] = t.state.listAttempts(news.id);
		expect(na?.status).toBe("failed");
		expect(na?.error).toContain("超时");
		// the trapped output was printed but never adopted
		expect(
			readFileSync(join(t.home, "runs", news.id, "attempt-1.jsonl"), "utf8"),
		).toContain("NVDA 发布季度财报");
		expect(existsSync(join(t.home, "runs", news.id, "output-1.json"))).toBe(
			false,
		);
		// macro was still running: stopped by the coordinator, its answer dropped too
		const macro = t.stepJob(runId, "macro");
		const [ma] = t.state.listAttempts(macro.id);
		expect(ma?.status).toBe("failed");
		expect(ma?.error).toContain("流程已停止");
		expect(existsSync(join(t.home, "runs", macro.id, "output-1.json"))).toBe(
			false,
		);
		const wf = t.coordinator.get(runId);
		expect(wf?.steps.find((s) => s.def.id === "macro")?.data).toBeUndefined();
		expect(wf?.error).toContain("news");
		expect(t.stepJob(runId, "book").status).toBe("cancelled");
		expect(t.runner.running()).toHaveLength(0);
	});

	test("a step answering failed fails the run with its reason", async () => {
		const t = workflowEnv(
			okScript({
				stock: [
					{ output: { status: "failed", reason: "查不到这个标的的行情" } },
				],
			}),
		);
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{},
			"interactive",
		);
		expect(await t.drive(runId)).toBe("failed");
		expect(t.stepJob(runId, "stock").status).toBe("failed");
		expect(t.state.listAttempts(t.stepJob(runId, "stock").id)[0]?.status).toBe(
			"succeeded",
		);
		expect(t.coordinator.get(runId)?.error).toContain("查不到这个标的的行情");
	});

	test("a scheduled workflow job runs through the runner and pushes its result", async () => {
		const t = workflowEnv(okScript());
		const job = t.state.enqueueJob({
			kind: "workflow",
			key: "sched:wf:1",
			payload: {
				trigger: "schedule",
				schedule_id: "weekly-impact",
				fire: "2026-12-03T07:00:00Z",
				args: {
					workflow: "event_impact",
					prompt_note: "NVDA 财报",
					focus: ["NVDA"],
				},
			},
			maxAttempts: 1,
		});
		t.runner.startJob(job);
		expect(await t.drive(job.id)).toBe("succeeded");
		const first = t.markers().find((m) => m.step === "macro");
		expect(first.prompt).toContain("事件：NVDA 财报");
		expect(first.prompt).toContain("关注：NVDA");
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message).toMatchObject({ kind: "brief" });
		expect(t.push.sent[0]?.message.body).toContain(DATA.book.summary);
		// every number checked out (no claims to fail): no warning line
		expect(t.push.sent[0]?.message.body).not.toContain("⚠");
	});

	test("restart: queued steps of a workflow no longer running are cancelled", async () => {
		const t = workflowEnv(okScript());
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{},
			"interactive",
		);
		// a new daemon: recovery failed the parent, this coordinator never saw the run
		t.state.transaction(() => {
			for (const a of t.state.listRunningAttempts())
				t.state.settleAttempt(a.id, "stale");
		});
		expect(t.state.getJob(runId)?.status).toBe("failed");
		const fresh = new Coordinator(t.svc, t.runner);
		fresh.start();
		expect(t.stepJob(runId, "book").status).toBe("cancelled");
		fresh.close();
	});
});
