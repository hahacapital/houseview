import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeRef, RUN_PROMPT_MAX, zRunMeta } from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { CUT_MARK } from "../src/orchestrator/prompt-fit.js";
import {
	loadWorkflow,
	type WorkflowDef,
} from "../src/orchestrator/workflow.js";
import { callTool } from "../src/tools/registry.js";
import { bigData } from "./support/big-step-data.js";
import {
	DATA,
	ok,
	okScript,
	type Round,
	workflowEnv,
} from "./support/workflow-env.js";

type Env = ReturnType<typeof workflowEnv>;

// biome-ignore lint/suspicious/noExplicitAny: tool results are loosely typed JSON
const tool = (t: Env, name: string, args: unknown): Promise<any> =>
	callTool(t.ctx, name, args, "all");

const AS_OF = "2026-12-02T00:00:00Z";
const NVDA = makeRef({
	kind: "series",
	seriesId: "yahoo:NVDA:close_raw",
	obsDate: "2026-12-01",
	vintage: "",
	asOf: AS_OF,
});

/** The stock step answering NVDA's close as `close` (the source says 145.25). */
function stock(close: string, o: Partial<Round> = {}): Round {
	return {
		...ok(
			{
				summary: `NVDA 收盘 ${close} 美元`,
				symbols: [{ symbol: "NVDA", summary: `收盘 ${close} 美元` }],
			},
			[
				{
					text: `NVDA 收盘 ${close} 美元`,
					numbers: [{ value: close, ref: NVDA }],
				},
			],
		),
		...o,
	};
}

/** The book step with one claim on NVDA's close. */
function book(close: string): Round {
	return ok(DATA.book, [
		{ text: `NVDA 收盘 ${close}`, numbers: [{ value: close, ref: NVDA }] },
	]);
}

/** The book step with its own summary (and notes), and the claims it lists. */
function bookSays(
	summary: string,
	claims: unknown[] = [],
	note = "按当前股数估算",
): Round {
	return ok(
		{ summary, positions: [{ symbol: "NVDA", held: true, note }] },
		claims,
	);
}

/** The macro step with a number in its claim's text that it does not list. */
const macroUncited = ok(DATA.macro, [
	{ text: "联邦基金利率在 4.5% 上方", numbers: [] },
]);

function env(script: Record<string, Round[]>, defs?: WorkflowDef) {
	const t = workflowEnv(okScript(script), {
		...(defs ? { defs: { event_impact: defs } } : {}),
	});
	t.ctx.series.upsertSeries({
		id: "yahoo:NVDA:close_raw",
		name: "NVDA",
		source: "t",
		unit: "USD",
		freq: "D",
		connectorHash: "",
		license: "",
	});
	t.ctx.series.addObservations([
		{
			seriesId: "yahoo:NVDA:close_raw",
			obsDate: "2026-12-01",
			availableAt: "2026-12-01T22:00:00Z",
			value: 145.25,
			vintage: "",
			fetchedAt: "2026-12-01T22:00:00Z",
		},
	]);
	return t;
}

const meta = (t: Env, runId: string) =>
	zRunMeta.parse(
		JSON.parse(readFileSync(join(t.home, "runs", runId, "meta.json"), "utf8")),
	);

const runsOf = (t: Env, step: string) =>
	t.markers().filter((m) => m.step === step);

const resumeOf = (m: { args: string[] }) =>
	m.args.includes("--resume")
		? m.args[m.args.indexOf("--resume") + 1]
		: undefined;

/** Provenance check of workflow step outputs (plan 6 H2's deferred part, with G). */
describe("workflow provenance", () => {
	test("every number right: no rewrite, provenance ok, the scheduled push has no warning", async () => {
		const t = env({ stock: [stock("145.25")], book: [book("145.25")] });
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{ event: "NVDA 财报" },
			"schedule",
		);
		expect(await t.drive(runId)).toBe("succeeded");
		expect(t.markers()).toHaveLength(4);
		expect(t.markers().some((m) => resumeOf(m) !== undefined)).toBe(false);
		const m = meta(t, runId);
		expect(m.status).toBe("succeeded");
		expect(m.provenance).toMatchObject({
			status: "ok",
			checked: 2,
			failures: [],
			rewritten: false,
		});
		const result = t.coordinator.get(runId)?.result;
		expect(result?.provenance.status).toBe("ok");
		expect(result?.steps.every((s) => s.verified)).toBe(true);
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message.body).toBe(DATA.book.summary);
		const r = await tool(t, "runs_list", {});
		expect(r.runs[0]).toMatchObject({
			job_id: runId,
			provenance_status: "ok",
		});
	});

	test("a step wrong, then fixed: two attempts on the same session; later steps get the fixed data", async () => {
		const t = env({ stock: [stock("150.10"), stock("145.25")] });
		const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
		expect(await t.drive(runId)).toBe("succeeded");
		const job = t.stepJob(runId, "stock");
		const attempts = t.state.listAttempts(job.id);
		expect(attempts.map((a) => a.status)).toEqual(["succeeded", "succeeded"]);
		expect(job.status).toBe("succeeded");
		const [first, second] = runsOf(t, "stock");
		expect(resumeOf(first)).toBeUndefined();
		expect(resumeOf(second)).toBe("sess-stock-1");
		// the rewrite prompt names the number, why, and what the source says
		expect(second.prompt).toContain("步骤：stock");
		expect(second.prompt).toContain("「150.10」");
		expect(second.prompt).toContain("和出处的值对不上");
		expect(second.prompt).toContain("按出处应为 145.25");
		// each step ran once more at most; book waited for the fixed data
		expect(runsOf(t, "book")).toHaveLength(1);
		const bookPrompt: string = runsOf(t, "book")[0].prompt;
		expect(bookPrompt).toContain("NVDA 收盘 145.25 美元");
		expect(bookPrompt).not.toContain("150.10");
		const wf = t.coordinator.get(runId);
		const s = wf?.steps.find((x) => x.def.id === "stock");
		expect(s?.asked).toBe(0);
		expect(meta(t, runId).provenance).toMatchObject({
			status: "ok",
			rewritten: true,
			first_failures: [{ status: "mismatch", value: "150.10" }],
		});
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message.body).not.toContain("⚠");
	});

	test("wrong twice: the data is kept, unverified; the warning counts every step's failures", async () => {
		const t = env({
			stock: [stock("150.10"), stock("150.20")],
			macro: [macroUncited, macroUncited],
		});
		const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
		expect(await t.drive(runId)).toBe("succeeded");
		expect(runsOf(t, "stock")).toHaveLength(2);
		expect(runsOf(t, "macro")).toHaveLength(2);
		// the kept data went on to book
		expect(runsOf(t, "book")[0].prompt).toContain("NVDA 收盘 150.20 美元");
		const p = meta(t, runId).provenance;
		expect(p?.status).toBe("unverified");
		expect(p?.failures.map((f) => f.status).sort()).toEqual([
			"mismatch",
			"missing_ref",
		]);
		expect(p?.failures.find((f) => f.status === "mismatch")?.where).toContain(
			"stock",
		);
		const result = t.coordinator.get(runId)?.result;
		expect(result?.steps.filter((s) => !s.verified).map((s) => s.id)).toEqual([
			"macro",
			"stock",
		]);
		expect(t.push.sent[0]?.message.body).toBe(
			`${DATA.book.summary}\n\n⚠ 有 2 个数字未核实。`,
		);
		const r = await tool(t, "runs_list", {});
		expect(r.runs[0].provenance_status).toBe("unverified");
	});

	test("a rewrite the monthly cap has no room for is not run: the output is unverified", async () => {
		// The first three steps (0.4 each) start within 1.2 and cost 0.1 each;
		// book starts (0.3 + 0.5 <= 1.2), but its rewrite would need another
		// 0.5 on top of book's own reservation: 0.3 + 0.5 + 0.5 > 1.2.
		const cheap = (r: Round): Round => ({ ...r, cost: 0.1 });
		const t = env({
			macro: [cheap(ok(DATA.macro))],
			stock: [cheap(stock("145.25"))],
			news: [cheap(ok(DATA.news))],
			book: [book("150.10"), book("145.25")],
		});
		t.writeConfig("limits", "version: 1\nmonthly_usd: 1.2\n");
		const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
		expect(await t.drive(runId)).toBe("succeeded");
		expect(runsOf(t, "book")).toHaveLength(1);
		expect(t.state.listAttempts(t.stepJob(runId, "book").id)).toHaveLength(1);
		const p = meta(t, runId).provenance;
		expect(p).toMatchObject({ status: "unverified", rewritten: false });
		expect(p?.rewrite_error).toContain("本月花费已到上限");
		expect(t.push.sent.map((x) => x.message.body)).toContain(
			`${DATA.book.summary}\n\n⚠ 有 1 个数字未核实。`,
		);
	});

	test("the late output of a rewrite that timed out is dropped; the first output stays, unverified", async () => {
		const d = loadWorkflow("event_impact");
		const defs: WorkflowDef = {
			...d,
			steps: d.steps.map((s) =>
				s.id === "stock" ? { ...s, wall_clock_sec: 1 } : s,
			),
		};
		const t = env(
			{
				stock: [
					stock("150.10"),
					// answers right, but only when killed: after its attempt ended
					stock("145.25", { sleep_ms: 10_000, trap_term: true }),
				],
			},
			defs,
		);
		const runId = t.coordinator.startWorkflow(
			"event_impact",
			{},
			"interactive",
		);
		expect(await t.drive(runId)).toBe("succeeded");
		const job = t.stepJob(runId, "stock");
		const [a1, a2] = t.state.listAttempts(job.id);
		expect(a1?.status).toBe("succeeded");
		expect(a2?.status).toBe("failed");
		expect(a2?.error).toContain("超时");
		// printed, never adopted
		expect(
			readFileSync(join(t.home, "runs", job.id, "attempt-2.jsonl"), "utf8"),
		).toContain("145.25");
		expect(existsSync(join(t.home, "runs", job.id, "output-2.json"))).toBe(
			false,
		);
		expect(job.status).toBe("succeeded");
		expect(runsOf(t, "book")[0].prompt).toContain("NVDA 收盘 150.10 美元");
		const p = meta(t, runId).provenance;
		expect(p?.status).toBe("unverified");
		expect(p?.rewritten).toBe(false);
		expect(p?.rewrite_error).toContain("超时");
		const w = await tool(t, "workflow_wait", { run_id: runId, timeout_sec: 1 });
		expect(w.result.provenance.status).toBe("unverified");
		expect(
			w.result.steps.find((s: { id: string }) => s.id === "stock").verified,
		).toBe(false);
	});

	test("an answer that returns ok is checked too; its rewrite is not a needs_input round", async () => {
		const t = env({
			stock: [
				{
					output: {
						status: "needs_input",
						questions: [{ id: "q1", text: "哪一天的收盘价？", why: "没写" }],
					},
				},
				stock("150.10"),
				stock("145.25"),
			],
		});
		const r = await tool(t, "workflow_start", {
			name: "event_impact",
			args: { symbols: ["NVDA"] },
		});
		const runId: string = r.run_id;
		expect(await t.drive(runId)).toBe("needs_input");
		await tool(t, "workflow_answer", {
			run_id: runId,
			step: "stock",
			answers: [{ id: "q1", text: "12 月 1 日" }],
		});
		expect(await t.drive(runId)).toBe("succeeded");
		const runs = runsOf(t, "stock");
		expect(runs).toHaveLength(3);
		expect(runs.slice(1).map(resumeOf)).toEqual([
			"sess-stock-1",
			"sess-stock-1",
		]);
		expect(runs[2].prompt).toContain("「150.10」");
		const s = t.coordinator.get(runId)?.steps.find((x) => x.def.id === "stock");
		expect(s?.asked).toBe(1);
		expect(s?.rewrites).toBe(1);
		expect(meta(t, runId).provenance).toMatchObject({
			status: "ok",
			rewritten: true,
		});
		expect(runsOf(t, "book")[0].prompt).toContain("NVDA 收盘 145.25 美元");
	});

	describe("numbers in the steps' data texts (what the push and workflow_wait show)", () => {
		test("a number in book's summary that no claim lists gets the rewrite; fixed, there is no warning", async () => {
			const t = env({
				stock: [stock("145.25")],
				book: [
					bookSays("NVDA 占组合 4.2%，影响有限"),
					bookSays("NVDA 在组合里占比不大，影响有限"),
				],
			});
			const runId = t.coordinator.startWorkflow(
				"event_impact",
				{ event: "NVDA 财报" },
				"schedule",
			);
			expect(await t.drive(runId)).toBe("succeeded");
			const [first, second] = runsOf(t, "book");
			expect(resumeOf(first)).toBeUndefined();
			expect(resumeOf(second)).toBe("sess-book-1");
			expect(second.prompt).toContain("步骤：book");
			expect(second.prompt).toContain("data.summary「4.2%」：没有出处");
			const p = meta(t, runId).provenance;
			expect(p).toMatchObject({ status: "ok", failures: [], rewritten: true });
			expect(p?.first_failures).toEqual([
				expect.objectContaining({
					status: "missing_ref",
					value: "4.2%",
					where: expect.stringContaining("book"),
				}),
			]);
			expect(t.push.sent).toHaveLength(1);
			expect(t.push.sent[0]?.message.body).toBe(
				"NVDA 在组合里占比不大，影响有限",
			);
		});

		test("still unlisted after the rewrite: the warning counts it with the other steps' failures", async () => {
			const t = env({
				stock: [stock("145.25")],
				macro: [macroUncited, macroUncited],
				book: [
					bookSays("NVDA 占组合 4.2%，影响有限"),
					bookSays("NVDA 占组合 4.2%，影响有限"),
				],
			});
			const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
			expect(await t.drive(runId)).toBe("succeeded");
			expect(runsOf(t, "book")).toHaveLength(2);
			const p = meta(t, runId).provenance;
			expect(p?.status).toBe("unverified");
			expect(p?.failures.map((f) => [f.status, f.value])).toEqual([
				["missing_ref", "4.5%"],
				["missing_ref", "4.2%"],
			]);
			expect(p?.failures[1]?.where).toBe(
				"步骤 book（对组合的影响） data.summary",
			);
			const result = t.coordinator.get(runId)?.result;
			expect(result?.steps.filter((s) => !s.verified).map((s) => s.id)).toEqual(
				["macro", "book"],
			);
			expect(t.push.sent[0]?.message.body).toBe(
				"NVDA 占组合 4.2%，影响有限\n\n⚠ 有 2 个数字未核实。",
			);
			const w = await tool(t, "workflow_wait", {
				run_id: runId,
				timeout_sec: 1,
			});
			expect(w.result.provenance.failures).toHaveLength(2);
		});

		test("the same unlisted number in book's claim text and its summary counts once", async () => {
			const t = env({
				stock: [stock("145.25")],
				book: [
					bookSays("NVDA 占组合 4.2%", [
						{ text: "NVDA 占组合 4.2%", numbers: [] },
					]),
					bookSays("NVDA 占组合 4.2%", [
						{ text: "NVDA 占组合 4.2%", numbers: [] },
					]),
				],
			});
			const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
			expect(await t.drive(runId)).toBe("succeeded");
			expect(meta(t, runId).provenance?.failures).toHaveLength(1);
			expect(t.push.sent[0]?.message.body).toContain("⚠ 有 1 个数字未核实。");
		});

		test("dates, years, times and quarters in the summary are not numbers to cite", async () => {
			const summary =
				"NVDA 于 2026-12-01 16:30 公布 2026 年 Q3 财报（11 月 30 日预告，12/1 发布），影响有限";
			const t = env({ stock: [stock("145.25")], book: [bookSays(summary)] });
			const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
			expect(await t.drive(runId)).toBe("succeeded");
			expect(runsOf(t, "book")).toHaveLength(1);
			expect(meta(t, runId).provenance).toMatchObject({
				status: "ok",
				failures: [],
			});
			expect(t.push.sent[0]?.message.body).toBe(summary);
		});

		test("book may repeat a number its input steps listed; one nobody listed is flagged", async () => {
			// 145.25 is in stock's claims (book saw stock's data); 3.1% is in no claim
			const t = env({
				stock: [stock("145.25")],
				book: [
					bookSays("NVDA 收盘 145.25 美元，较前一日跌 3.1%"),
					bookSays("NVDA 收盘 145.25 美元"),
				],
			});
			const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
			expect(await t.drive(runId)).toBe("succeeded");
			const [, second] = runsOf(t, "book");
			expect(second.prompt).toContain("「3.1%」");
			expect(second.prompt).not.toContain("「145.25」");
			expect(meta(t, runId).provenance).toMatchObject({
				status: "ok",
				rewritten: true,
			});
			expect(meta(t, runId).provenance?.first_failures).toHaveLength(1);
		});

		test("book is given its inputs' listed numbers with their refs, and can compute from them", async () => {
			const t = env({
				stock: [stock("145.25")],
				book: [
					bookSays("按 2 股估算，NVDA 市值 290.50 美元", [
						{
							text: "NVDA 市值 290.50 美元",
							numbers: [{ value: "290.50", formula: "$1 * 2", inputs: [NVDA] }],
						},
					]),
				],
			});
			const runId = t.coordinator.startWorkflow("event_impact", {}, "schedule");
			expect(await t.drive(runId)).toBe("succeeded");
			const prompt: string = runsOf(t, "book")[0].prompt;
			expect(prompt).toContain("前面步骤 claims 里列出的数字和出处");
			expect(prompt).toContain(
				JSON.stringify({ stock: [{ value: "145.25", ref: NVDA }] }),
			);
			expect(runsOf(t, "book")).toHaveLength(1);
			expect(meta(t, runId).provenance).toMatchObject({
				status: "ok",
				checked: 2,
				failures: [],
			});
		});

		test("every other text of a step's data is checked too, not its refs or tickers", async () => {
			const t = env({
				stock: [stock("145.25")],
				news: [
					ok({
						summary: "NVDA 发布季度财报",
						items: [
							{
								title: "NVDA 8-K",
								ref: "news:sec_edgar:12345678",
								symbols: ["NVDA"],
								point: "营收 351 亿美元",
							},
						],
					}),
				],
				book: [
					bookSays("影响有限", [], "持有 1,250 股"),
					bookSays("影响有限", [], "持有股数见持仓"),
				],
			});
			const runId = t.coordinator.startWorkflow(
				"event_impact",
				{},
				"interactive",
			);
			expect(await t.drive(runId)).toBe("succeeded");
			// an item's point is prose; its ref is not
			expect(runsOf(t, "news")).toHaveLength(2);
			expect(runsOf(t, "news")[1].prompt).toContain(
				"data.items[0].point「351 亿」",
			);
			expect(runsOf(t, "news")[1].prompt).not.toContain("12345678");
			const [, second] = runsOf(t, "book");
			expect(second.prompt).toContain("data.positions[0].note「1,250」");
		});
		test("the stock step's per-symbol summaries are prose, though they sit under `symbols`", async () => {
			const t = env({
				stock: [
					ok({
						summary: "NVDA 财报后上涨",
						symbols: [{ symbol: "NVDA", summary: "盘后涨 6.5%" }],
					}),
					ok(DATA.stock),
				],
			});
			const runId = t.coordinator.startWorkflow(
				"event_impact",
				{},
				"interactive",
			);
			expect(await t.drive(runId)).toBe("succeeded");
			expect(runsOf(t, "stock")).toHaveLength(2);
			expect(runsOf(t, "stock")[1].prompt).toContain(
				"data.symbols[0].summary「6.5%」",
			);
		});
	});

	describe("large inputs (backlog #93)", () => {
		/** `n` numbers computed from NVDA's close (145.25 × k, k from `from`), all verifiable. */
		const multiples = (from: number, n: number) =>
			Array.from({ length: n }, (_, i) => ({
				value: (145.25 * (from + i)).toFixed(2),
				formula: `$1 * ${from + i}`,
				inputs: [NVDA],
			}));
		const big = bigData();
		const claimOf = (from: number) => [
			{ text: "按 NVDA 收盘价推算的一组数值", numbers: multiples(from, 20) },
		];

		test("book's prompt stays under the cap with every listed number and ref, the cut marked; the run succeeds", async () => {
			const t = env({
				macro: [ok(big.macro, claimOf(1))],
				stock: [ok(big.stock, claimOf(21))],
				news: [ok(big.news, claimOf(41))],
				book: [
					bookSays("按 2 股估算，NVDA 市值 290.50 美元", [
						{
							text: "NVDA 市值 290.50 美元",
							numbers: [{ value: "290.50", formula: "$1 * 2", inputs: [NVDA] }],
						},
					]),
				],
			});
			// what the old prompt would have embedded is far past the cap
			expect(JSON.stringify(big, null, 2).length).toBeGreaterThan(
				2 * RUN_PROMPT_MAX,
			);
			const runId = t.coordinator.startWorkflow(
				"event_impact",
				{ symbols: ["NVDA"], event: "NVDA 财报" },
				"schedule",
			);
			expect(await t.drive(runId)).toBe("succeeded");
			const [bookRun] = runsOf(t, "book");
			const prompt: string = bookRun.prompt;
			expect(prompt.length).toBeLessThanOrEqual(RUN_PROMPT_MAX);
			for (const from of [1, 21, 41])
				for (const n of multiples(from, 20))
					expect(prompt).toContain(JSON.stringify(n));
			for (const it of big.news.items) expect(prompt).toContain(it.ref);
			expect(prompt).toContain(CUT_MARK);
			expect(prompt).toContain("被截掉的部分不要猜，也不要引用");
			// the task and the output rules are all still there
			expect(prompt).toContain("步骤：book");
			expect(prompt).toContain('做不了时 status 写 "failed"');
			expect(meta(t, runId).provenance).toMatchObject({
				status: "ok",
				failures: [],
			});
			const log = readFileSync(join(t.home, "logs", "workflows.jsonl"), "utf8");
			expect(log).toContain('"event":"inputs_trimmed"');
		});
	});
});
