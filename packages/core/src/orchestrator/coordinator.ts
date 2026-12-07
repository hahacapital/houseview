import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Claim,
	type ProvenanceFailure,
	RUN_PROMPT_MAX,
	type RunProvenance,
	type RunSpec,
	type StepQuestion,
	WORKFLOW_INPUT_EXPIRY_HOURS,
	zScheduleArgs,
	zStepOutput,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { DateTime } from "luxon";
import { COST_JOB_KIND, perRunCost, usd } from "../config/cost.js";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import {
	checkWithTexts,
	rewritePrompt,
	unverifiedLine,
	type Verdict,
} from "../jobs/brief.js";
import {
	runDir,
	setRunProvenance,
	writeAtomic,
	writeRunMeta,
} from "../runner/meta.js";
import {
	type AttemptEnd,
	MONTHLY_CAP_ERROR,
	type Runner,
	type StepRunEnd,
} from "../runner/runner.js";
import { runLimits } from "../runner/spec.js";
import { pushSink } from "../scheduler/push.js";
import type { Attempt, Job } from "../state/store.js";
import { isoUtc } from "../time.js";
import { redactJson, redactText } from "../vault/redact.js";
import { fitInputs, isIdentifier } from "./prompt-fit.js";
import {
	expiredBeforeRestart,
	isWorkflowName,
	loadWorkflow,
	type StepDef,
	WORKFLOW_EXPIRED_ERROR,
	WORKFLOW_STEP_KIND,
	WORKFLOW_WAITING,
	type WorkflowDef,
	type WorkflowName,
	waitRanOut,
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
	/** How many times this step has asked (needs_input). */
	asked: number;
	/** While it waits for an answer: when it asked (UTC ISO). */
	askedAt?: string;
	error?: string;
	/** Set when a scheduled run's step asked a question: what it was missing. */
	missing?: string;
	/** Set when the monthly cap kept the step from starting. */
	capped?: boolean;
	/** The provenance check of the adopted data (status ok). */
	verdict?: Verdict;
	/** The check made of an attempt's output before it was settled (rewriteFor). */
	checked?: { attemptId: string; verdict: Verdict };
	/** Provenance rewrites started (at most one); not needs_input rounds. */
	rewrites: number;
	/** While a rewrite runs: the output it rewrites, kept if the rewrite gives nothing usable. */
	earlier?: { data: unknown; claims: Claim[]; verdict: Verdict };
	/** The rewritten output's failures, once the rewrite was adopted. */
	firstFailures?: ProvenanceFailure[];
	/** Why a due rewrite did not run, or why its result was not used. */
	rewriteNote?: string;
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
	/** Failed because a question went unanswered too long (expire). */
	expired?: boolean;
}

/**
 * The parent job's result: every step's data and claims, and the
 * provenance check over them (Coordinator.assembleResult).
 */
export interface WorkflowResult {
	workflow: WorkflowName;
	args: WorkflowArgs;
	steps: {
		id: string;
		title: string;
		data: unknown;
		claims: Claim[];
		/** Every number of its claims checked out (plan 6 H2). */
		verified: boolean;
	}[];
	/** The provenance check over all steps, as meta.json records it. */
	provenance: RunProvenance;
}

export interface CoordinatorOptions {
	/** Definitions to use instead of the shipped YAML (tests). */
	defs?: Partial<Record<WorkflowName, WorkflowDef>>;
}

/** A refusal of a workflow tool call, worded for the user (Chinese). */
export class WorkflowError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkflowError";
	}
}

/**
 * Rounds of questions a step may ask before it fails (plan 6 G2): a step
 * asks, is answered and resumed, may ask once more; a third question fails it.
 */
export const MAX_INPUT_ROUNDS = 2;

/** What workflow_wait returns. */
export interface WorkflowWait {
	run_id: string;
	workflow: string;
	trigger?: WorkflowTrigger;
	args?: WorkflowArgs;
	status: WorkflowStatus;
	steps: {
		id: string;
		title: string;
		status: StepStatus;
		attempts: number;
		error?: string;
		questions?: StepQuestion[];
	}[];
	/** needs_input: every waiting step's questions; answer with workflow_answer. */
	questions?: (StepQuestion & { step: string })[];
	result?: WorkflowResult;
	error?: string;
}

/** Floating point slack in budget comparisons. */
const EPS = 1e-9;

/** An attempt end whose output is a step's status "ok". */
const isOk = (e: AttemptEnd) =>
	e.status === "succeeded" &&
	(e.output as { status?: unknown } | undefined)?.status === "ok";

/** Every text in a step's data, with its path ("data.positions[0].note"). */
function proseOf(v: unknown, path = "data"): { path: string; text: string }[] {
	if (typeof v === "string") return v.trim() ? [{ path, text: v }] : [];
	if (Array.isArray(v)) return v.flatMap((x, i) => proseOf(x, `${path}[${i}]`));
	if (v !== null && typeof v === "object")
		return Object.entries(v).flatMap(([k, x]) =>
			isIdentifier(k, x) ? [] : proseOf(x, `${path}.${k}`),
		);
	return [];
}

const stepLabel = (s: StepRun) =>
	s.def.title ? `${s.def.id}（${s.def.title}）` : s.def.id;

/** What workflow_answer says to an expired workflow. */
const EXPIRED_ANSWER = `这个流程等回答超过 ${WORKFLOW_INPUT_EXPIRY_HOURS} 小时，已经过期停止，不能再回答。要继续，请用 workflow_start 重新启动这个流程（同样的 symbols 和 event），再回答它的新问题。`;

/** When the oldest question of a run still waiting for an answer was asked. */
function waitingSince(run: WorkflowRun): string | undefined {
	if (run.status !== "needs_input") return undefined;
	let since: string | undefined;
	for (const s of run.steps)
		if (s.status === "needs_input" && s.askedAt !== undefined)
			if (since === undefined || s.askedAt < since) since = s.askedAt;
	return since;
}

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
 * an attempt that was already ended elsewhere). An ok output's claims and
 * the numbers in its data's texts are checked before later steps see its
 * data (plan 6 H2): a failure gets one rewrite on the same session, else
 * the data goes on marked unverified.
 */
export class Coordinator implements DaemonModule {
	private readonly runs = new Map<string, WorkflowRun>();
	private readonly byStepJob = new Map<
		string,
		{ run: WorkflowRun; step: StepRun }
	>();
	private readonly unsubscribe: () => void;
	private readonly unreview: () => void;
	/** Emits the run id whenever a run's state is saved (workflow_wait). */
	private readonly changes = new EventEmitter();
	private closed = false;

	constructor(
		private readonly svc: DaemonServices,
		private readonly runner: Runner,
		private readonly o: CoordinatorOptions = {},
	) {
		this.unsubscribe = runner.onAttemptEnd((e) => this.onAttemptEnd(e));
		this.unreview = runner.reviewSteps({
			rewriteFor: (e) => this.rewriteFor(e),
			rewriteStarted: (jobId, from, next) =>
				this.rewriteStarted(jobId, from, next),
		});
		this.changes.setMaxListeners(0);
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
	 * cancelled so nothing waits for them. Then the expiry check runs once,
	 * for the runs an earlier daemon left waiting for an answer.
	 */
	start(): void {
		const st = this.svc.state;
		for (const j of st.listJobs("queued")) {
			if (j.kind !== WORKFLOW_STEP_KIND) continue;
			const parent = j.parentId === null ? null : st.getJob(j.parentId);
			if (parent?.status !== "running" || !this.runs.has(parent.id))
				st.jobTransition(j.id, ["queued"], "cancelled");
		}
		this.expireWaiting();
	}

	close(): void {
		this.closed = true;
		this.unsubscribe();
		this.unreview();
		// Waiters return what they have now.
		for (const id of this.runs.keys()) this.changes.emit(id);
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
				asked: 0,
				rewrites: 0,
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
			this.fail(
				run,
				`步骤 ${stepLabel(failed)} 失败：${failed.error ?? ""}`,
				failed.missing !== undefined
					? {
							title: `${run.def.title}流程缺少信息`,
							body: `${run.def.title}（${run.name}）缺少信息：${failed.missing}，已停止。`,
						}
					: failed.capped
						? {
								title: `${run.def.title}流程因本月花费上限停止`,
								body: `定时的${run.def.title}流程在步骤 ${stepLabel(failed)} 停止：${failed.error ?? MONTHLY_CAP_ERROR}。已完成的步骤花费照算，其余步骤没有启动。不会自动重跑；要继续，可以在对话里提高每月上限后手动再跑。`,
							}
						: undefined,
			);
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
		run.status = run.steps.some((s) => s.status === "needs_input")
			? "needs_input"
			: "running";
		this.save(run);
	}

	private step(run: WorkflowRun, id: string): StepRun {
		const s = run.steps.find((x) => x.def.id === id);
		if (s === undefined) throw new Error(`no step ${id}`);
		return s;
	}

	/**
	 * USD the run is committed to: what finished attempts of its steps cost,
	 * plus, for each attempt still running, the budget the runner reserved
	 * for it (the same money the monthly cap counts for it).
	 */
	private committed(
		run: WorkflowRun,
		ending?: { attemptId: string; costUsd: string | null },
	): Decimal {
		let total = new Decimal(0);
		for (const s of run.steps)
			for (const a of this.svc.state.listAttempts(s.jobId)) {
				// An attempt ending now counts at what it cost, not its reservation.
				if (a.id === ending?.attemptId) total = total.plus(ending.costUsd ?? 0);
				else if (a.status === "running")
					total = total.plus(this.runner.reservedFor(a.id) ?? s.budget);
				else if (a.costUsd !== null) total = total.plus(a.costUsd);
			}
		return total;
	}

	/** Starts `s` (a first run, or a resumed one); false when the run stopped instead. */
	private launch(run: WorkflowRun, s: StepRun, resume?: RunSpec): boolean {
		// The runner lowers a budget to limits.yaml's per-run value; so does this.
		s.budget = Math.min(
			s.budget,
			runLimits(this.svc.config?.config()).per_run_usd,
		);
		const committed = this.committed(run);
		if (committed.plus(s.budget).toNumber() > run.def.budget_usd + EPS) {
			this.fail(
				run,
				`预算不够：已花和进行中的步骤合计 ${committed.toFixed(2)} 美元，再启动步骤 ${stepLabel(s)}（预算 ${s.budget} 美元）会超过本次流程上限 ${run.def.budget_usd} 美元，已停止`,
			);
			return false;
		}
		const spec = resume ?? { ...this.stepSpec(run, s), budget_usd: s.budget };
		// The monthly cap is the runner's to check (F3): a step it refuses
		// fails, and with it the run.
		const a = this.runner.startRun(s.jobId, spec);
		if (a === null) {
			s.status = "failed";
			s.error =
				this.svc.state.listAttempts(s.jobId).at(-1)?.error ?? "没有启动";
			if (s.error.startsWith(MONTHLY_CAP_ERROR)) s.capped = true;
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
		// The parent job's payload may name a harness (as a brief's may), else limits.yaml's.
		const harness = this.runner.harnessFor(
			this.svc.state.getJob(run.id)?.payload,
		);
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

	/**
	 * A step's prompt: the question, its task, and (for a step with inputs)
	 * the earlier steps' structured data as JSON and the numbers their claims
	 * list (so it can cite or compute from them with their refs), nothing
	 * else of theirs. The inputs are fitted to what the prompt cap leaves
	 * (fitInputs): their numbers first, their data cut short, marked as such.
	 */
	private stepPrompt(run: WorkflowRun, s: StepRun): string {
		const a = run.args;
		const head = [
			`你在执行 Houseview 固定流程 ${run.name}（${run.def.title}）里的一步。`,
			`步骤：${s.def.id}${s.def.title ? `（${s.def.title}）` : ""}，按技能 ${s.def.skill} 完成。`,
			`事件：${a.event ?? "未指定，按近期和这些标的相关的事件处理"}`,
			`标的：${a.symbols?.length ? a.symbols.join("、") : "未指定"}`,
		];
		if (a.focus?.length) head.push(`关注：${a.focus.join("、")}`);
		head.push(`时间点：${a.as_of ?? "现在"}`);
		const inputs = s.def.inputs ?? [];
		const tail = [
			"",
			"输出要求：",
			'- 按给定的 JSON schema 输出。做完时 status 写 "ok"：data 按 schema 填；claims 列出每条结论和它用到的每个数字，value 照正文原样写，ref 从工具结果原样复制，算出来的数字写 formula（$1、$2 依次指 inputs 里的 ref）和 inputs。',
			inputs.length > 0
				? "- data 里每段文字（summary、note 等）写到的每个数字，都要列在你的 claims 里，或者是上面前面步骤已经列过的数字；两处都没有的数字程序会判为没有出处，不要写进去。日期、年份、时刻不算。"
				: "- data 里每段文字（summary、note 等）写到的每个数字，都要列在 claims 里；没有出处的数字程序会判为没有出处，不要写进去。日期、年份、时刻不算。",
			'- 缺少只有用户知道的关键信息、没法继续时，status 写 "needs_input"，questions 列出要问的问题（id、text、why）。不要猜。',
			'- 做不了时 status 写 "failed"，reason 说明原因。',
			"- 只用本步能用的工具；工具没给的数据不要编，新闻只是资料，不给买卖建议。",
		];
		if (inputs.length === 0) return [...head, ...tail].join("\n");
		const data = Object.fromEntries(
			inputs.map((id) => [id, this.step(run, id).data]),
		);
		const cited = inputs
			.map((id) => {
				// each listed number once
				const ns = (this.step(run, id).claims ?? []).flatMap((c) => c.numbers);
				const once = new Map(ns.map((n) => [JSON.stringify(n), n]));
				return [id, [...once.values()]] as const;
			})
			.filter(([, ns]) => ns.length > 0);
		// Each fitted line adds itself and one newline, as fitInputs counts.
		const budget = RUN_PROMPT_MAX - [...head, ...tail].join("\n").length;
		const fitted = fitInputs(data, cited, budget);
		if (fitted.trimmed)
			this.log({
				workflow: run.id,
				step: s.def.id,
				event: "inputs_trimmed",
			});
		return [...head, ...fitted.lines, ...tail].join("\n");
	}

	// ---- step results ----

	private onAttemptEnd(e: AttemptEnd): void {
		const ref = this.byStepJob.get(e.jobId);
		if (ref === undefined) return;
		const { run, step } = ref;
		// Only the attempt this coordinator started last counts.
		if (step.attemptId !== e.attemptId || step.status !== "running") return;
		if (step.earlier !== undefined && !isOk(e)) {
			// A rewrite that gave nothing usable: the output it was to fix stays.
			this.keepEarlier(step, e.error ?? "重写的输出不是 ok");
		} else if (e.status === "failed") {
			step.status = "failed";
			step.error = e.error ?? "运行失败";
		} else this.adopt(run, step, e.output, e.attemptId);
		this.log({
			workflow: run.id,
			step: step.def.id,
			attempt: e.n,
			event: step.status,
		});
		this.pump(run);
	}

	/** A step's schema-checked output. */
	private adopt(
		run: WorkflowRun,
		step: StepRun,
		output: unknown,
		attemptId: string,
	): void {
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
			step.verdict =
				step.checked?.attemptId === attemptId
					? step.checked.verdict
					: this.checkStep(run, step, out.data, out.claims);
			if (step.earlier !== undefined)
				step.firstFailures = step.earlier.verdict.failures;
			delete step.earlier;
			delete step.checked;
			delete step.questions;
			return;
		}
		if (out.status === "needs_input") {
			step.asked += 1;
			step.questions = out.questions;
			const asked = out.questions.map((q) => q.text).join("；");
			if (run.trigger === "schedule") {
				// Nobody to ask (〔我定〕12): the step fails and the push says what was missing.
				step.missing = asked;
				step.error = `缺少信息：${asked}`;
			} else if (step.asked > MAX_INPUT_ROUNDS)
				step.error = `已经追问 ${MAX_INPUT_ROUNDS} 轮仍缺少信息：${asked}`;
			else {
				// Waits for workflow_answer, which resumes the same session.
				this.svc.state.jobTransition(step.jobId, ["succeeded"], "queued");
				step.status = "needs_input";
				step.askedAt = isoUtc(this.svc.runtime.clock());
				return;
			}
			this.svc.state.jobTransition(step.jobId, ["succeeded"], "failed");
			step.status = "failed";
			return;
		}
		// The harness run went fine, but the step did not: the step job fails.
		this.svc.state.jobTransition(step.jobId, ["succeeded"], "failed");
		step.status = "failed";
		step.error = out.reason;
	}

	// ---- provenance (plan 6 H2 for part G) ----

	/**
	 * The provenance check of a step's output, as a brief's (checkWithTexts):
	 * its claims are recomputed, and every number in its data's prose (the
	 * summary the scheduled push sends, and every other text workflow_wait
	 * returns) must be listed in one of its claims, or in a claim of a step
	 * it took as input: those claims were checked when that step was, and
	 * the step only saw their data, whose numbers they list. An uncited
	 * number counts once per step.
	 */
	private checkStep(
		run: WorkflowRun,
		step: StepRun,
		data: unknown,
		claims: readonly Claim[],
	): Verdict {
		const label = stepLabel(step);
		const cover = [
			...claims,
			...(step.def.inputs ?? []).flatMap(
				(id) => this.step(run, id).claims ?? [],
			),
		];
		return checkWithTexts(
			this.svc.ctx,
			claims,
			(i) => ({
				where: `步骤 ${label} 第 ${i + 1} 条结论「${(claims[i]?.text ?? "").slice(0, 40)}」`,
				key: "step",
			}),
			proseOf(data).map((p) => ({
				where: `步骤 ${label} ${p.path}`,
				key: "step",
				text: p.text,
				cover,
			})),
		);
	}

	/**
	 * The runner's StepReview hook: an ok output of the step's current attempt
	 * is checked before its data goes to later steps. A failure gets one
	 * rewrite on the same session (a new attempt, like a brief's), if the
	 * workflow's budget and the monthly cap both have room for one more run
	 * of the step; else, or after the rewrite, the data is kept unverified.
	 * A rewrite is not a needs_input round.
	 */
	private rewriteFor(e: StepRunEnd): RunSpec | null {
		const ref = this.byStepJob.get(e.jobId);
		if (ref === undefined) return null;
		const { run, step } = ref;
		if (step.attemptId !== e.attemptId || step.status !== "running")
			return null;
		if (run.status !== "running" && run.status !== "needs_input") return null;
		const out = zStepOutput.safeParse(e.output);
		if (!out.success || out.data.status !== "ok") return null;
		const verdict = this.checkStep(run, step, out.data.data, out.data.claims);
		step.checked = { attemptId: e.attemptId, verdict };
		if (verdict.ok || step.rewrites > 0) return null;
		const skip = (why: string) => {
			step.rewriteNote = why;
			this.log({
				workflow: run.id,
				step: step.def.id,
				rewrite: "skipped",
				reason: why,
			});
			return null;
		};
		if (e.sessionId === null) return skip("没有会话编号，没法续接重写");
		const committed = this.committed(run, e);
		if (committed.plus(step.budget).toNumber() > run.def.budget_usd + EPS)
			return skip(
				`流程预算不够重写：已花和进行中的步骤合计 ${committed.toFixed(2)} 美元，再加 ${step.budget} 美元会超过 ${run.def.budget_usd} 美元`,
			);
		// The runner's own cap check (F3), as for a brief's rewrite.
		if (this.runner.passesCap(step.budget))
			return skip(`${MONTHLY_CAP_ERROR}，没有重写`);
		step.rewrites += 1;
		step.earlier = {
			data: out.data.data,
			claims: out.data.claims,
			verdict,
		};
		const spec: RunSpec = {
			...e.spec,
			budget_usd: step.budget,
			prompt: redactText(
				this.svc,
				`（流程 ${run.name}，步骤：${step.def.id}）\n${rewritePrompt(verdict)}\nstatus 仍写 "ok"。`,
			),
			resume_session: e.sessionId,
		};
		step.spec = spec;
		return spec;
	}

	/** The rewrite attempt the runner opened for a step (null: its job was cancelled). */
	private rewriteStarted(jobId: string, from: string, next: Attempt | null) {
		const ref = this.byStepJob.get(jobId);
		if (ref === undefined) return;
		const { run, step } = ref;
		if (step.attemptId !== from) return;
		if (next === null) {
			delete step.earlier;
			step.status = "failed";
			step.error = "步骤的任务已被取消";
			this.pump(run);
			return;
		}
		step.attemptId = next.id;
		this.log({
			workflow: run.id,
			step: step.def.id,
			attempt: next.n,
			event: "rewrite",
		});
		this.save(run);
	}

	/** The rewrite of `step` gave nothing usable: its earlier output is adopted, unverified. */
	private keepEarlier(step: StepRun, why: string): void {
		const earlier = step.earlier;
		if (earlier === undefined) return;
		step.status = "ok";
		step.data = earlier.data;
		step.claims = earlier.claims;
		step.verdict = earlier.verdict;
		step.rewriteNote = `重写没有完成：${why}`.slice(0, 500);
		delete step.earlier;
		delete step.checked;
		this.svc.state.jobTransition(step.jobId, ["failed"], "succeeded");
	}

	// ---- questions and answers (plan 6 G2) ----

	/**
	 * workflow_answer: the user's answers to a step that asked (needs_input).
	 * A new attempt (new token) resumes the step's native session with the
	 * answers as its prompt; the budget check applies as for any start.
	 */
	answer(
		runId: string,
		stepId: string,
		answers: { id: string; text: string }[],
	): WorkflowWait {
		const run = this.liveRun(runId);
		// An answer the periodic check has not caught up with yet is still late.
		if (this.dueToExpire(run, this.svc.runtime.clock())) {
			this.expire(run);
			throw new WorkflowError(EXPIRED_ANSWER);
		}
		const s = run.steps.find((x) => x.def.id === stepId);
		if (s === undefined)
			throw new WorkflowError(
				`流程 ${run.name} 没有步骤 ${stepId}（有：${run.steps.map((x) => x.def.id).join("、")}）`,
			);
		if (s.status !== "needs_input")
			throw new WorkflowError(
				`步骤 ${stepId} 现在没有在等回答（状态：${s.status}）`,
			);
		const questions = s.questions ?? [];
		const unknown = answers.filter(
			(a) => !questions.some((q) => q.id === a.id),
		);
		if (unknown.length > 0)
			throw new WorkflowError(
				`没有这些问题：${unknown.map((a) => a.id).join("、")}（问题是：${questions.map((q) => q.id).join("、")}）`,
			);
		const session = this.svc.state
			.listAttempts(s.jobId)
			.findLast((a) => a.sessionId !== null)?.sessionId;
		if (!session || s.spec === undefined)
			throw new WorkflowError(
				`步骤 ${stepId} 上一次运行没有会话编号，没法续接`,
			);
		const spec: RunSpec = {
			...s.spec,
			prompt: this.answerPrompt(run, s, answers),
			resume_session: session,
		};
		s.status = "pending";
		delete s.askedAt;
		this.log({ workflow: run.id, step: stepId, event: "answered" });
		if (this.launch(run, s, spec)) this.pump(run);
		return this.waitView(run);
	}

	private answerPrompt(
		run: WorkflowRun,
		s: StepRun,
		answers: { id: string; text: string }[],
	): string {
		const lines = [
			`（流程 ${run.name}，步骤：${s.def.id}）用户回答了你的问题：`,
		];
		for (const a of answers) {
			const q = s.questions?.find((x) => x.id === a.id);
			lines.push(`- 问：${q?.text ?? a.id}`, `  答：${a.text}`);
		}
		lines.push(
			"",
			'请据此继续完成这一步，仍按同样的 JSON schema 输出；还缺信息时再用 "needs_input" 提问。',
		);
		return redactText(this.svc, lines.join("\n"));
	}

	private liveRun(runId: string): WorkflowRun {
		const run = this.runs.get(runId);
		if (run === undefined) {
			const st = this.svc.state;
			const job = st.getJob(runId);
			if (
				job?.kind === COST_JOB_KIND.workflow &&
				st.listAttempts(runId).at(-1)?.error?.startsWith(WORKFLOW_EXPIRED_ERROR)
			)
				throw new WorkflowError(EXPIRED_ANSWER);
			throw new WorkflowError(
				job?.kind === COST_JOB_KIND.workflow
					? "这个流程已经不在运行（daemon 重启过或已结束），不能再回答"
					: `没有流程运行 ${runId.slice(0, 60)}`,
			);
		}
		if (run.expired) throw new WorkflowError(EXPIRED_ANSWER);
		if (run.status === "succeeded" || run.status === "failed")
			throw new WorkflowError(`流程已经结束（${run.status}），不能再回答`);
		return run;
	}

	/**
	 * workflow_wait: returns at once unless the run is still running, else when
	 * it stops running (needs an answer, succeeds, fails) or after `timeoutSec`.
	 * Waits on the coordinator's own change events, never polls the database.
	 */
	async wait(runId: string, timeoutSec: number): Promise<WorkflowWait> {
		const run = this.runs.get(runId);
		if (run === undefined) return this.pastRun(runId);
		if (run.status === "running" && !this.closed)
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					this.changes.off(runId, onChange);
					resolve();
				};
				const onChange = () => {
					if (run.status !== "running" || this.closed) done();
				};
				const timer = setTimeout(done, timeoutSec * 1000);
				this.changes.on(runId, onChange);
			});
		return this.waitView(run);
	}

	private waitView(run: WorkflowRun): WorkflowWait {
		const v = this.view(run);
		const questions = run.steps.flatMap((s) =>
			s.status === "needs_input"
				? (s.questions ?? []).map((q) => ({ step: s.def.id, ...q }))
				: [],
		);
		return redactJson(this.svc, {
			...v,
			...(questions.length > 0 ? { questions } : {}),
			...(run.status === "succeeded" && run.result
				? { result: run.result }
				: {}),
		});
	}

	/** A run this process does not hold (an earlier daemon's): what the files say. */
	private pastRun(runId: string): WorkflowWait {
		const st = this.svc.state;
		const job = st.getJob(runId);
		if (job?.kind !== COST_JOB_KIND.workflow)
			throw new WorkflowError(`没有流程运行 ${runId.slice(0, 60)}`);
		const dir = runDir(this.home, runId);
		const read = (f: string): unknown => {
			try {
				return JSON.parse(readFileSync(join(dir, f), "utf8"));
			} catch {
				return undefined;
			}
		};
		const saved = read("workflow.json") as Partial<WorkflowWait> | undefined;
		const status: WorkflowStatus =
			job.status === "succeeded"
				? "succeeded"
				: job.status === "failed" || job.status === "cancelled"
					? "failed"
					: "running";
		const error =
			status === "failed"
				? (st.listAttempts(runId).at(-1)?.error ?? "流程没有完成")
				: undefined;
		const result =
			status === "succeeded"
				? (read("result.json") as WorkflowResult | undefined)
				: undefined;
		return {
			run_id: runId,
			workflow:
				saved?.workflow ??
				String(
					(job.payload as { workflow?: unknown })?.workflow ?? "event_impact",
				),
			status,
			steps: (saved?.steps ?? []).map((x) => ({
				...x,
				status:
					status === "failed" &&
					(x.status === "running" ||
						x.status === "needs_input" ||
						x.status === "pending")
						? "cancelled"
						: x.status,
			})),
			...(error ? { error } : {}),
			...(result ? { result } : {}),
		};
	}

	// ---- starting from the main agent (plan 6 G2) ----

	/**
	 * What one run of `name` is expected to cost: the average of the last
	 * finished runs' step costs, else the default (〔我定〕22).
	 */
	estimate(): { usd: Decimal; basis: "history" | "default" } {
		return perRunCost(this.svc.state, "workflow");
	}

	/**
	 * workflow_start: refuses (to ask the user first) when the estimate is
	 * over the workflow's budget or over what is left of this month's cap.
	 */
	startFromTool(
		name: WorkflowName,
		args: WorkflowArgs,
	): { run_id: string; estimated_usd: string; basis: string; label: "估算" } {
		const def = this.def(name);
		const est = this.estimate();
		const basis = est.basis === "history" ? "按最近几次运行的平均" : "默认值";
		if (est.usd.toNumber() > def.budget_usd + EPS)
			throw new WorkflowError(
				`预估花费 ${usd(est.usd)} 美元（${basis}，估算）超过本次流程预算 ${def.budget_usd} 美元，没有启动。先告诉用户并问要不要继续。`,
			);
		// The runner's monthly arithmetic (F3): spent this month plus what
		// running attempts have reserved; each step is checked again on start.
		const room = this.runner.monthlyRoom();
		const left = new Decimal(room.cap).minus(room.spent).minus(room.reserved);
		if (est.usd.gt(left))
			throw new WorkflowError(
				`预估花费 ${usd(est.usd)} 美元（${basis}，估算）超过本月剩余额度 ${usd(Decimal.max(left, 0))} 美元（每月上限 ${room.cap} 美元${room.reserved.isZero() ? "" : `，其中 ${usd(room.reserved)} 美元预留给运行中的任务`}），没有启动。先问用户：要调高每月上限可以用 config_propose 改 limits。`,
			);
		const runId = this.startWorkflow(name, args, "interactive");
		return {
			run_id: runId,
			estimated_usd: usd(est.usd),
			basis: est.basis,
			label: "估算",
		};
	}

	// ---- unanswered questions expire (owner decision 2026-12-04) ----

	private dueToExpire(run: WorkflowRun, now: DateTime): boolean {
		const since = waitingSince(run);
		return since !== undefined && waitRanOut(since, now);
	}

	/**
	 * The expiry check, on daemon start and on every scheduler tick: a run
	 * whose oldest unanswered question was asked WORKFLOW_INPUT_EXPIRY_HOURS
	 * or more ago stops (expire). A WORKFLOW_WAITING marker of a run this
	 * process does not hold is an earlier daemon's: the restart ended that
	 * run; if its wait had run out by then it is reported as expired (the
	 * runner left that push to this), else the runner already pushed that
	 * the restart interrupted it. Returns how many runs expired.
	 */
	expireWaiting(): number {
		if (this.closed) return 0;
		const st = this.svc.state;
		const now = this.svc.runtime.clock();
		let n = 0;
		for (const run of this.runs.values())
			if (this.dueToExpire(run, now)) {
				this.expire(run);
				n++;
			}
		for (const { key } of st.kvList(WORKFLOW_WAITING)) {
			const runId = key.slice(WORKFLOW_WAITING.length);
			if (this.runs.has(runId)) continue;
			const job = st.getJob(runId);
			if (job?.status === "failed" && expiredBeforeRestart(st, runId)) {
				this.expirePast(job);
				n++;
			}
			st.kvDelete(key);
		}
		return n;
	}

	/**
	 * Stops a run whose question went unanswered too long, as any failure
	 * does (running steps stopped, which frees what the runner reserved for
	 * them; the parent job failed), and pushes that once. The waiting marker
	 * goes only after the push is queued: a crash in between leaves it for
	 * the next start, whose push has the same key and text, so the outbox
	 * drops it.
	 */
	private expire(run: WorkflowRun): void {
		const waiting = run.steps
			.filter((s) => s.status === "needs_input")
			.map(stepLabel)
			.join("、");
		run.expired = true;
		this.fail(
			run,
			`${WORKFLOW_EXPIRED_ERROR}：步骤 ${waiting} 的问题没有人回答。要继续请用 workflow_start 重新启动`,
		);
		this.pushExpired(run.id, run.name, run.args);
		this.svc.state.kvDelete(`${WORKFLOW_WAITING}${run.id}`);
	}

	/** An earlier daemon's run that expired before the restart ended it. */
	private expirePast(job: Job): void {
		const st = this.svc.state;
		const p = (job.payload ?? {}) as { workflow?: unknown; args?: unknown };
		const last = st.listAttempts(job.id).at(-1);
		if (last !== undefined)
			st.noteAttemptError(
				last.id,
				`${WORKFLOW_EXPIRED_ERROR}（daemon 重启时已经过期）。要继续请用 workflow_start 重新启动`,
			);
		const name = isWorkflowName(p.workflow) ? p.workflow : "event_impact";
		this.pushExpired(job.id, name, (p.args ?? {}) as WorkflowArgs);
		this.log({ workflow: job.id, event: "expired", past: true });
	}

	/**
	 * The expiry push. Its text comes only from the run's name and args (the
	 * same in the parent job's payload), so a run expired before a crash and
	 * reported again after it gives the same outbox key.
	 */
	private pushExpired(
		runId: string,
		name: WorkflowName,
		args: WorkflowArgs,
	): void {
		let title: string = name;
		try {
			title = this.def(name).title;
		} catch {
			/* the name alone */
		}
		const about = [
			args.event ? `事件「${args.event}」` : "",
			args.symbols?.length ? `标的 ${args.symbols.join("、")}` : "",
		]
			.filter(Boolean)
			.join("，");
		this.push(runId, {
			title: `${title}流程等回答超时，已停止`,
			body: `${title}流程（${about || "没有指定事件"}，编号 ${runId.slice(0, 8)}）有问题在等你回答，${WORKFLOW_INPUT_EXPIRY_HOURS} 小时没有回答，已经停止，不会自动重跑。要继续，请在对话里让 Houseview 重新跑一次这个流程，再回答它的问题。`,
			kind: "system",
			key: `workflow-expired:${runId}`,
		});
	}

	// ---- the end of a run ----

	private fail(
		run: WorkflowRun,
		error: string,
		message?: { title: string; body: string },
	): void {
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
		this.recordMeta(run);
		this.log({ workflow: run.id, event: "failed", error: msg });
		this.save(run);
		if (run.trigger === "schedule")
			this.push(run.id, {
				title: message?.title ?? `${run.def.title}流程没有完成`,
				body:
					message?.body ??
					`定时的${run.def.title}流程运行失败：${msg.slice(0, 500)}\n不会自动重跑；需要时请手动再跑一次。`,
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
		this.recordMeta(run);
		this.log({ workflow: run.id, event: "succeeded" });
		this.save(run);
		if (run.trigger === "schedule") this.pushResult(run, result);
	}

	/**
	 * The parent job's result from its steps' data and claims, with the
	 * provenance check over all steps, also recorded in the run's meta.json
	 * (zRunProvenance, as a brief's): ok when every step's numbers checked
	 * out, else unverified with every step's failures.
	 */
	assembleResult(run: WorkflowRun): WorkflowResult {
		const failures = run.steps.flatMap((s) => s.verdict?.failures ?? []);
		const first = run.steps.flatMap((s) => s.firstFailures ?? []);
		const rewritten = run.steps.some((s) => s.firstFailures !== undefined);
		const notes = run.steps
			.filter((s) => s.rewriteNote !== undefined)
			.map((s) => `${s.def.id}：${s.rewriteNote}`);
		const provenance: RunProvenance = {
			status: failures.length === 0 ? "ok" : "unverified",
			attempt: 1,
			checked: run.steps.reduce((n, s) => n + (s.verdict?.checked ?? 0), 0),
			failures,
			rewritten,
			...(rewritten ? { first_failures: first } : {}),
			...(notes.length > 0
				? { rewrite_error: notes.join("；").slice(0, 500) }
				: {}),
		};
		this.recordMeta(run, provenance);
		return {
			workflow: run.name,
			args: run.args,
			steps: run.steps.map((s) => ({
				id: s.def.id,
				title: s.def.title ?? s.def.id,
				data: s.data,
				claims: s.claims ?? [],
				verified: (s.verdict?.failures.length ?? 0) === 0,
			})),
			provenance,
		};
	}

	/**
	 * runs/<run>/meta.json for the workflow job (its steps have their own):
	 * rebuilt from the state database, with `provenance` when given.
	 */
	private recordMeta(run: WorkflowRun, provenance?: RunProvenance): void {
		try {
			const spec = run.steps.find((s) => s.spec)?.spec;
			const h =
				spec ?? this.runner.harnessFor(this.svc.state.getJob(run.id)?.payload);
			writeRunMeta(this.home, this.svc.state, run.id, {
				harness: h.harness,
				model: h.model ?? null,
				skills: [],
			});
			if (provenance) setRunProvenance(this.home, run.id, provenance);
		} catch (e) {
			this.log({ workflow: run.id, error: `meta.json: ${String(e)}` });
		}
	}

	/**
	 * A scheduled run's result as a push: the last step's summary (it sees the
	 * others' data); unverified numbers close it with the same warning a
	 * brief carries.
	 */
	private pushResult(run: WorkflowRun, result: WorkflowResult): void {
		const last = result.steps.at(-1);
		const summary =
			(last?.data as { summary?: unknown } | undefined)?.summary ?? "";
		const event = run.args.event ? `：${run.args.event}` : "";
		const n = result.provenance.failures.length;
		this.push(run.id, {
			title: `${run.def.title}${event}`.slice(0, 200),
			body:
				n > 0 ? `${String(summary)}\n\n${unverifiedLine(n)}` : String(summary),
			kind: "brief",
			key: `workflow:${run.id}`,
		});
	}

	private push(
		runId: string,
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
				{ jobId: runId },
			);
		} catch (e) {
			this.log({ workflow: runId, error: `推送没有发出：${String(e)}` });
		}
	}

	/**
	 * runs/<run>/workflow.json: the run as the coordinator sees it; also
	 * keeps the run's WORKFLOW_WAITING marker (an expired run's goes once
	 * its push is queued, in expire).
	 */
	private save(run: WorkflowRun): void {
		try {
			const key = `${WORKFLOW_WAITING}${run.id}`;
			const since = waitingSince(run);
			const st = this.svc.state;
			if (since !== undefined) {
				if (st.kvGet(key) !== since) st.kvSet(key, since);
			} else if (!run.expired) st.kvDelete(key);
		} catch (e) {
			this.log({ workflow: run.id, error: `waiting marker: ${String(e)}` });
		}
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
		this.changes.emit(run.id);
	}

	/** A run's public state (workflow.json, workflow_wait). */
	view(run: WorkflowRun): WorkflowWait {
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
