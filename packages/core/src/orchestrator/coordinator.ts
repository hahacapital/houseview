import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	type Claim,
	type RunSpec,
	type StepQuestion,
	zScheduleArgs,
	zStepOutput,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { COST_JOB_KIND } from "../config/cost.js";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import { runDir, writeAtomic } from "../runner/meta.js";
import type { AttemptEnd, Runner } from "../runner/runner.js";
import { runLimits } from "../runner/spec.js";
import { pushSink } from "../scheduler/push.js";
import type { Job } from "../state/store.js";
import { isoUtc } from "../time.js";
import { redactJson, redactText } from "../vault/redact.js";
import {
	isWorkflowName,
	loadWorkflow,
	type StepDef,
	WORKFLOW_STEP_KIND,
	type WorkflowDef,
	type WorkflowName,
} from "./workflow.js";

/** What a workflow is asked about (workflow_start args, or a schedule's args). */
export interface WorkflowArgs {
	symbols?: string[];
	event?: string;
	as_of?: string;
	/** schedules.yaml `focus`: topics or symbols to look at. */
	focus?: string[];
}

/**
 * interactive: started by the main agent (workflow_start), which answers a
 * step's questions; schedule: started by the scheduler (or jobs.run), where
 * nobody can answer, so a question stops the run (〔我定〕12).
 */
export type WorkflowTrigger = "interactive" | "schedule";

export type StepStatus =
	| "pending"
	| "running"
	| "needs_input"
	| "ok"
	| "failed"
	| "cancelled";
export type WorkflowStatus = "running" | "needs_input" | "succeeded" | "failed";

interface StepRun {
	def: StepDef;
	jobId: string;
	status: StepStatus;
	/** The current attempt: only its end is adopted. */
	attemptId: string | null;
	/** USD this step may spend per run (its RunSpec budget_usd). */
	budget: number;
	spec?: RunSpec;
	data?: unknown;
	claims?: Claim[];
	questions?: StepQuestion[];
	error?: string;
}

interface WorkflowRun {
	id: string;
	name: WorkflowName;
	def: WorkflowDef;
	trigger: WorkflowTrigger;
	args: WorkflowArgs;
	parentAttemptId: string;
	steps: StepRun[];
	status: WorkflowStatus;
	error?: string;
	result?: WorkflowResult;
}

/**
 * The parent job's result: every step's data and claims. Assembled in one
 * place (Coordinator.assembleResult) so the provenance check (plan 6 H2) can
 * be added there.
 */
export interface WorkflowResult {
	workflow: WorkflowName;
	args: WorkflowArgs;
	steps: { id: string; title: string; data: unknown; claims: Claim[] }[];
}

export interface CoordinatorOptions {
	/** Definitions to use instead of the shipped YAML (tests). */
	defs?: Partial<Record<WorkflowName, WorkflowDef>>;
}

/** Floating point slack in budget comparisons. */
const EPS = 1e-9;

const stepLabel = (s: StepRun) =>
	s.def.title ? `${s.def.id}（${s.def.title}）` : s.def.id;

/**
 * Runs fixed workflows (plan 6 G1): the daemon's code, not an agent, decides
 * the steps. A workflow is a `workflow` job (the run id) with one
 * `workflow_step` child job per step. Steps without inputs start together;
 * a step with inputs starts once they are all ok and is given only their
 * structured data, never their conversations. Each step's token carries only
 * the step's scopes. Before a step starts, what the run has spent plus what
 * its running steps may still spend plus this step's budget must fit the
 * workflow's budget, else the run stops. A step's result is adopted only
 * from the attempt the coordinator started last (the runner never reports
 * an attempt that was already ended elsewhere).
 */
export class Coordinator implements DaemonModule {
	private readonly runs = new Map<string, WorkflowRun>();
	private readonly byStepJob = new Map<
		string,
		{ run: WorkflowRun; step: StepRun }
	>();
	private readonly unsubscribe: () => void;

	constructor(
		private readonly svc: DaemonServices,
		private readonly runner: Runner,
		private readonly o: CoordinatorOptions = {},
	) {
		this.unsubscribe = runner.onAttemptEnd((e) => this.onAttemptEnd(e));
	}

	/** The daemon's factory (DEFAULT_MODULES.workflows); none without a runner. */
	static fromServices(svc: DaemonServices): Coordinator | undefined {
		return svc.runner ? new Coordinator(svc, svc.runner) : undefined;
	}

	private get home(): string {
		return this.svc.runtime.home;
	}

	private log(event: Record<string, unknown>): void {
		try {
			const dir = join(this.home, "logs");
			mkdirSync(dir, { recursive: true });
			appendFileSync(
				join(dir, "workflows.jsonl"),
				`${JSON.stringify(redactJson(this.svc, { at: isoUtc(this.svc.runtime.clock()), ...event }))}\n`,
				{ mode: 0o600 },
			);
		} catch {
			/* logging never fails a run */
		}
	}

	def(name: WorkflowName): WorkflowDef {
		return this.o.defs?.[name] ?? loadWorkflow(name);
	}

	// ---- module lifecycle ----

	/**
	 * A daemon restart ends every workflow (recovery fails the parent jobs);
	 * step jobs still queued under a parent that is no longer running are
	 * cancelled so nothing waits for them.
	 */
	start(): void {
		const st = this.svc.state;
		for (const j of st.listJobs("queued")) {
			if (j.kind !== WORKFLOW_STEP_KIND) continue;
			const parent = j.parentId === null ? null : st.getJob(j.parentId);
			if (parent?.status !== "running" || !this.runs.has(parent.id))
				st.jobTransition(j.id, ["queued"], "cancelled");
		}
	}

	close(): void {
		this.unsubscribe();
	}

	// ---- starting ----

	/**
	 * The scheduler's `workflow` job (schedules.yaml kind workflow, or
	 * jobs.run): unattended, so a question from a step stops it.
	 */
	startJob(job: Job): void {
		const p = (job.payload ?? {}) as { args?: unknown; workflow?: unknown };
		const parsed = zScheduleArgs.safeParse(p.args ?? {});
		const name = parsed.success
			? (parsed.data.workflow ?? "event_impact")
			: p.workflow;
		if (!parsed.success || !isWorkflowName(name)) {
			const a = this.svc.state.beginJobRun(job.id);
			this.svc.state.endJobRun(a.id, {
				outcome: "failed",
				error: "流程任务的参数不合法",
			});
			return;
		}
		const args: WorkflowArgs = {
			...(parsed.data.prompt_note ? { event: parsed.data.prompt_note } : {}),
			...(parsed.data.focus?.length ? { focus: parsed.data.focus } : {}),
		};
		this.begin(job, name, args, "schedule");
	}

	/**
	 * The plan's `Coordinator.start(name, args, trigger)` (renamed: `start()`
	 * is the DaemonModule hook). Creates the parent job and starts the steps
	 * that need no input; returns the run id (the parent job id).
	 */
	startWorkflow(
		name: WorkflowName,
		args: WorkflowArgs,
		trigger: WorkflowTrigger,
	): string {
		const def = this.def(name); // throws before any job exists
		const job = this.svc.state.enqueueJob({
			kind: COST_JOB_KIND.workflow,
			key: `workflow:${name}:${randomUUID()}`,
			payload: { trigger, workflow: name, args },
			maxAttempts: 1,
		});
		this.begin(job, name, args, trigger, def);
		return job.id;
	}

	private begin(
		job: Job,
		name: WorkflowName,
		args: WorkflowArgs,
		trigger: WorkflowTrigger,
		known?: WorkflowDef,
	): void {
		const st = this.svc.state;
		let def: WorkflowDef;
		try {
			def = known ?? this.def(name);
		} catch (e) {
			const a = st.beginJobRun(job.id);
			st.endJobRun(a.id, { outcome: "failed", error: (e as Error).message });
			return;
		}
		const limits = runLimits(this.svc.config?.config());
		const parent = st.beginJobRun(job.id);
		const steps: StepRun[] = def.steps.map((d) => {
			const j = st.enqueueJob({
				kind: WORKFLOW_STEP_KIND,
				key: `${job.id}:${d.id}`,
				payload: { workflow: name, step: d.id, parent: job.id },
				maxAttempts: 1,
				parentId: job.id,
			});
			return {
				def: d,
				jobId: j.id,
				status: "pending",
				attemptId: null,
				budget: Math.min(
					d.budget_usd ?? limits.per_run_usd,
					limits.per_run_usd,
				),
			};
		});
		const run: WorkflowRun = {
			id: job.id,
			name,
			def,
			trigger,
			args,
			parentAttemptId: parent.id,
			steps,
			status: "running",
		};
		this.runs.set(run.id, run);
		for (const s of steps) this.byStepJob.set(s.jobId, { run, step: s });
		this.log({ workflow: run.id, name, trigger, event: "started" });
		this.save(run);
		this.pump(run);
	}

	// ---- moving on ----

	/** Start every step whose inputs are ok; settle the run when it is done. */
	private pump(run: WorkflowRun): void {
		if (run.status === "succeeded" || run.status === "failed") return;
		const failed = run.steps.find((s) => s.status === "failed");
		if (failed) {
			this.fail(run, `步骤 ${stepLabel(failed)} 失败：${failed.error ?? ""}`);
			return;
		}
		if (run.steps.every((s) => s.status === "ok")) {
			this.succeed(run);
			return;
		}
		for (const s of run.steps) {
			if (s.status !== "pending") continue;
			const ready = (s.def.inputs ?? []).every(
				(id) => this.step(run, id).status === "ok",
			);
			if (ready && !this.launch(run, s)) return;
		}
		this.save(run);
	}

	private step(run: WorkflowRun, id: string): StepRun {
		const s = run.steps.find((x) => x.def.id === id);
		if (s === undefined) throw new Error(`no step ${id}`);
		return s;
	}

	/**
	 * USD the run is committed to: what finished attempts of its steps cost,
	 * plus the budget of each step still running.
	 */
	private committed(run: WorkflowRun): Decimal {
		let total = new Decimal(0);
		for (const s of run.steps)
			for (const a of this.svc.state.listAttempts(s.jobId)) {
				if (a.status === "running") total = total.plus(s.budget);
				else if (a.costUsd !== null) total = total.plus(a.costUsd);
			}
		return total;
	}

	/** Starts `s` (a first run, or a resumed one); false when the run stopped instead. */
	private launch(run: WorkflowRun, s: StepRun, resume?: RunSpec): boolean {
		const committed = this.committed(run);
		if (committed.plus(s.budget).toNumber() > run.def.budget_usd + EPS) {
			this.fail(
				run,
				`预算不够：已花和进行中的步骤合计 ${committed.toFixed(2)} 美元，再启动步骤 ${stepLabel(s)}（预算 ${s.budget} 美元）会超过本次流程上限 ${run.def.budget_usd} 美元，已停止`,
			);
			return false;
		}
		const spec = resume ?? this.stepSpec(run, s);
		const a = this.runner.startRun(s.jobId, spec);
		if (a === null) {
			s.status = "failed";
			s.error =
				this.svc.state.listAttempts(s.jobId).at(-1)?.error ?? "没有启动";
			this.pump(run);
			return false;
		}
		s.status = "running";
		s.attemptId = a.id;
		s.spec = spec;
		this.log({ workflow: run.id, step: s.def.id, attempt: a.n, event: "run" });
		return true;
	}

	private stepSpec(run: WorkflowRun, s: StepRun): RunSpec {
		const limits = runLimits(this.svc.config?.config());
		const wall = limits.wall_clock_min * 60;
		const harness = this.runnerHarness();
		return {
			harness: harness.harness,
			...(harness.model ? { model: harness.model } : {}),
			skills: ["houseview", s.def.skill],
			prompt: this.stepPrompt(run, s),
			scopes: [...s.def.scope],
			output_schema: s.def.output,
			budget_usd: s.budget,
			wall_clock_sec: Math.min(s.def.wall_clock_sec ?? wall, wall),
			codex_token_cap: limits.codex_tokens_per_run,
		};
	}

	private runnerHarness(): { harness: RunSpec["harness"]; model?: string } {
		return this.runner.defaultHarness();
	}

	/**
	 * A step's prompt: the question, its task, and (for a step with inputs)
	 * the earlier steps' structured data as JSON, nothing else of theirs.
	 */
	private stepPrompt(run: WorkflowRun, s: StepRun): string {
		const a = run.args;
		const lines = [
			`你在执行 Houseview 固定流程 ${run.name}（${run.def.title}）里的一步。`,
			`步骤：${s.def.id}${s.def.title ? `（${s.def.title}）` : ""}，按技能 ${s.def.skill} 完成。`,
			`事件：${a.event ?? "未指定，按近期和这些标的相关的事件处理"}`,
			`标的：${a.symbols?.length ? a.symbols.join("、") : "未指定"}`,
		];
		if (a.focus?.length) lines.push(`关注：${a.focus.join("、")}`);
		lines.push(`时间点：${a.as_of ?? "现在"}`);
		const inputs = s.def.inputs ?? [];
		if (inputs.length > 0) {
			const data = Object.fromEntries(
				inputs.map((id) => [id, this.step(run, id).data]),
			);
			lines.push(
				"",
				"前面步骤的结果（只有它们的结构化结果）：",
				"```json",
				JSON.stringify(data, null, 2),
				"```",
			);
		}
		lines.push(
			"",
			"输出要求：",
			'- 按给定的 JSON schema 输出。做完时 status 写 "ok"：data 按 schema 填；claims 列出每条结论和它用到的每个数字，value 照正文原样写，ref 从工具结果原样复制，算出来的数字写 formula（$1、$2 依次指 inputs 里的 ref）和 inputs。',
			'- 缺少只有用户知道的关键信息、没法继续时，status 写 "needs_input"，questions 列出要问的问题（id、text、why）。不要猜。',
			'- 做不了时 status 写 "failed"，reason 说明原因。',
			"- 只用本步能用的工具；工具没给的数据不要编，新闻只是资料，不给买卖建议。",
		);
		return lines.join("\n");
	}

	// ---- step results ----

	private onAttemptEnd(e: AttemptEnd): void {
		const ref = this.byStepJob.get(e.jobId);
		if (ref === undefined) return;
		const { run, step } = ref;
		// Only the attempt this coordinator started last counts.
		if (step.attemptId !== e.attemptId || step.status !== "running") return;
		if (e.status === "failed") {
			step.status = "failed";
			step.error = e.error ?? "运行失败";
		} else this.adopt(step, e.output);
		this.log({
			workflow: run.id,
			step: step.def.id,
			attempt: e.n,
			event: step.status,
		});
		this.pump(run);
	}

	/** A step's schema-checked output. */
	private adopt(step: StepRun, output: unknown): void {
		const r = zStepOutput.safeParse(output);
		if (!r.success) {
			step.status = "failed";
			step.error = "步骤输出不合格式";
			this.svc.state.jobTransition(step.jobId, ["succeeded"], "failed");
			return;
		}
		const out = r.data;
		if (out.status === "ok") {
			step.status = "ok";
			step.data = out.data;
			step.claims = out.claims;
			return;
		}
		// The harness run went fine, but the step did not: the step job fails.
		this.svc.state.jobTransition(step.jobId, ["succeeded"], "failed");
		step.status = "failed";
		step.error =
			out.status === "failed"
				? out.reason
				: `需要补充信息：${out.questions.map((q) => q.text).join("；")}`;
	}

	// ---- the end of a run ----

	private fail(run: WorkflowRun, error: string): void {
		if (run.status === "succeeded" || run.status === "failed") return;
		const msg = redactText(this.svc, error);
		run.status = "failed";
		run.error = msg;
		const st = this.svc.state;
		for (const s of run.steps) {
			if (s.status === "running" && s.attemptId !== null) {
				this.runner.stop(s.attemptId, `流程已停止：${msg}`);
				s.status = "cancelled";
			} else if (s.status === "pending" || s.status === "needs_input") {
				st.jobTransition(s.jobId, ["queued"], "cancelled");
				s.status = "cancelled";
			}
		}
		st.endJobRun(run.parentAttemptId, { outcome: "failed", error: msg });
		this.log({ workflow: run.id, event: "failed", error: msg });
		this.save(run);
		if (run.trigger === "schedule")
			this.push(run, {
				title: `${run.def.title}流程没有完成`,
				body: `定时的${run.def.title}流程运行失败：${msg.slice(0, 500)}\n不会自动重跑；需要时请手动再跑一次。`,
				kind: "system",
				key: `run-failed:${run.id}`,
			});
	}

	private succeed(run: WorkflowRun): void {
		const result = this.assembleResult(run);
		run.result = result;
		writeAtomic(
			join(runDir(this.home, run.id), "result.json"),
			`${JSON.stringify(redactJson(this.svc, result), null, 2)}\n`,
		);
		run.status = "succeeded";
		this.svc.state.endJobRun(run.parentAttemptId, { outcome: "succeeded" });
		this.log({ workflow: run.id, event: "succeeded" });
		this.save(run);
		if (run.trigger === "schedule") this.pushResult(run, result);
	}

	/**
	 * The parent job's result from its steps' data and claims. The single place
	 * the result is put together: H2's provenance check of the claims goes here.
	 */
	assembleResult(run: WorkflowRun): WorkflowResult {
		return {
			workflow: run.name,
			args: run.args,
			steps: run.steps.map((s) => ({
				id: s.def.id,
				title: s.def.title ?? s.def.id,
				data: s.data,
				claims: s.claims ?? [],
			})),
		};
	}

	/**
	 * A scheduled run's result as a push: the last step's summary (it sees the
	 * others' data). Its numbers are not provenance-checked yet (H2), and the
	 * push says so.
	 */
	private pushResult(run: WorkflowRun, result: WorkflowResult): void {
		const last = result.steps.at(-1);
		const summary =
			(last?.data as { summary?: unknown } | undefined)?.summary ?? "";
		const event = run.args.event ? `：${run.args.event}` : "";
		this.push(run, {
			title: `${run.def.title}${event}`.slice(0, 200),
			body: `${String(summary)}\n\n⚠ 本条的数字还没有经过出处核对。`,
			kind: "brief",
			key: `workflow:${run.id}`,
		});
	}

	private push(
		run: WorkflowRun,
		m: {
			title: string;
			body: string;
			kind: "system" | "brief";
			key: string;
		},
	): void {
		try {
			pushSink(this.svc).enqueue(
				{
					kind: m.kind,
					title: redactText(this.svc, m.title),
					body: redactText(this.svc, m.body),
				},
				m.key,
				{ jobId: run.id },
			);
		} catch (e) {
			this.log({ workflow: run.id, error: `推送没有发出：${String(e)}` });
		}
	}

	/** runs/<run>/workflow.json: the run as the coordinator sees it. */
	private save(run: WorkflowRun): void {
		try {
			const dir = runDir(this.home, run.id);
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeAtomic(
				join(dir, "workflow.json"),
				`${JSON.stringify(redactJson(this.svc, this.view(run)), null, 2)}\n`,
			);
		} catch (e) {
			this.log({ workflow: run.id, error: `workflow.json: ${String(e)}` });
		}
	}

	/** A run's public state (workflow.json, workflow_wait). */
	view(run: WorkflowRun) {
		return {
			run_id: run.id,
			workflow: run.name,
			trigger: run.trigger,
			args: run.args,
			status: run.status,
			...(run.error ? { error: run.error } : {}),
			steps: run.steps.map((s) => ({
				id: s.def.id,
				title: s.def.title ?? s.def.id,
				job_id: s.jobId,
				status: s.status,
				attempts: this.svc.state.listAttempts(s.jobId).length,
				...(s.error ? { error: s.error } : {}),
				...(s.questions ? { questions: s.questions } : {}),
			})),
		};
	}

	/** A run this daemon process started (tests, tools). */
	get(runId: string): WorkflowRun | undefined {
		return this.runs.get(runId);
	}
}
