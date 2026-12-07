import { type ChildProcess, spawn } from "node:child_process";
import {
	createWriteStream,
	mkdirSync,
	type WriteStream,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	RUN_OUTPUT_SCHEMAS,
	type RunSpec,
	TOKEN_TTL_MAX_SEC,
	zRunSpec,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { z } from "zod";
import { COST_JOB_KIND } from "../config/cost.js";
import { crashPoint } from "../daemon/crash.js";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import { RunReview, type Verdict } from "../jobs/brief.js";
import {
	expiredBeforeRestart,
	WORKFLOW_STEP_KIND,
} from "../orchestrator/workflow.js";
import type { EventHit } from "../scheduler/events.js";
import { type AlertMessage, pushSink } from "../scheduler/push.js";
import type { UnattendedRunner } from "../scheduler/scheduler.js";
import { SELFCHECK_LIVE_JOB_KIND } from "../selfcheck-live.js";
import type { OutboxHandler } from "../state/dispatch.js";
import type { OutboxRow } from "../state/queues.js";
import { RECOVERED_FAILED } from "../state/recover.js";
import type { Attempt, Job } from "../state/store.js";
import { etDate, isoUtc } from "../time.js";
import { redactJson, redactText } from "../vault/redact.js";
import {
	type ArgsContext,
	CODEX_PASSED_ENV,
	claudeRunArgs,
	codexRunArgs,
} from "./args.js";
import { parseClaude } from "./harness/claude.js";
import { parseCodex } from "./harness/codex.js";
import { jsonLines, num, rec } from "./harness/common.js";
import { defaultPricesFile, loadPrices } from "./harness/prices.js";
import { harnessEnv, tailLines } from "./harness/spawn.js";
import type { HarnessName } from "./harness/types.js";
import {
	jobTrigger,
	outputFile,
	runDir,
	workDir,
	writeAtomic,
	writeRunMeta,
} from "./meta.js";
import { KILL_GRACE_MS, processStartTime, signalGroup } from "./orphans.js";
import { defaultPluginDir, type LoadedSkills, loadSkills } from "./skills.js";
import { harnessFor, promptTooLong, runLimits, specForJob } from "./spec.js";
import { capOf, monthOf, spendZone, spentThisMonth, usd2 } from "./spend.js";
import { dropNulls, strictOutputSchema } from "./strict-schema.js";

/** Why a run a daemon restart cut off is reported as failed. */
export const RESTART_ERROR = "daemon 重启，运行被中断（进程已终止）";

/** How the error of a job the monthly cap kept from starting begins. */
export const MONTHLY_CAP_ERROR = "本月花费已到上限";

/** stdout kept in memory for parsing, at most. */
const MAX_CAPTURE = 32 * 1024 * 1024;
/** Token lifetime past the wall clock, so a slow exit still finishes its last call. */
const TOKEN_SLACK_SEC = 300;

/** Vault entries the runner reads in `auth: api_key` mode, and the variable each becomes. */
export const API_KEY_ENTRIES: Record<
	HarnessName,
	{ entry: string; env: string }
> = {
	claude: { entry: "anthropic_api_key", env: "ANTHROPIC_API_KEY" },
	codex: { entry: "openai_api_key", env: "OPENAI_API_KEY" },
};

const KIND_LABEL: Record<string, string> = {
	brief: "简报",
	event_wake: "事件评估",
	workflow: "固定流程",
};

export interface RunnerOptions {
	/** Executables (default "claude", "codex" on PATH). */
	bins?: Partial<Record<HarnessName, string>>;
	/** Where skills are read from (default the repo's plugin/). */
	pluginDir?: string;
	/** The houseview MCP server (default: node <pluginDir>/server/houseview-mcp.mjs). */
	mcpServer?: { command: string; args: string[] };
	/** codex price table (default evals/prices.yaml). */
	pricesFile?: string;
	/**
	 * Harness and model for jobs the runner builds a spec for, over
	 * limits.yaml's (tests); a job's payload still wins (harnessFor).
	 */
	harness?: HarnessName;
	model?: string;
	/** The environment the child's allowlisted env is taken from (default process.env). */
	baseEnv?: NodeJS.ProcessEnv;
	/** Test seam: extra variable names the child may see (harnessEnv). */
	passEnv?: string[];
	/** SIGTERM → SIGKILL grace for a killed run (default 5 s). */
	killGraceMs?: number;
}

type KillReason = "timeout" | "tokens" | "stopped";

/**
 * How an attempt ended, as told to onAttemptEnd listeners. Only the current
 * attempt's end is told: a run whose attempt was already ended elsewhere
 * (stopped, recovered as stale) is dropped, its output never adopted.
 */
export interface AttemptEnd {
	jobId: string;
	attemptId: string;
	n: number;
	status: "succeeded" | "failed";
	/** The schema-checked structured output (succeeded only). */
	output?: unknown;
	error?: string;
	sessionId: string | null;
	costUsd: string | null;
}
export type AttemptEndListener = (e: AttemptEnd) => void;

/** A workflow step's run that ended with a schema-valid output, before it is settled. */
export interface StepRunEnd {
	jobId: string;
	attemptId: string;
	n: number;
	output: unknown;
	sessionId: string | null;
	costUsd: string | null;
	spec: RunSpec;
}

/**
 * The provenance seam for workflow steps (plan 6 H2 for part G), set by the
 * coordinator. `rewriteFor` runs before the attempt is settled: a spec
 * means "settle this attempt and continue the same job with this run"
 * (followUpAttempt, as a brief's rewrite does); null adopts the output.
 * `rewriteStarted` tells which attempt the rewrite is (null: the job was
 * cancelled meanwhile). The ended attempt is then not reported through
 * onAttemptEnd: the step goes on.
 */
export interface StepReview {
	rewriteFor(e: StepRunEnd): RunSpec | null;
	rewriteStarted(jobId: string, from: string, next: Attempt | null): void;
}

interface Live {
	attemptId: string;
	jobId: string;
	n: number;
	spec: RunSpec;
	skills: LoadedSkills["skills"];
	child: ChildProcess;
	pid: number | undefined;
	out: Buffer[];
	outSize: number;
	errTail: string;
	codexTokens: number;
	kill: KillReason | undefined;
	wall: NodeJS.Timeout | undefined;
	killTimer: NodeJS.Timeout | undefined;
	files: WriteStream[];
	spawnError: Error | undefined;
	done: Promise<void>;
}

/**
 * Line-buffered redaction of a child's stream into `file`: a secret split
 * across two chunks is still caught, since only whole lines are redacted.
 */
class RedactedLines {
	private rest = "";
	constructor(
		private readonly ws: WriteStream,
		private readonly redact: (s: string) => string,
		private readonly onLine?: (line: string) => void,
	) {}
	push(chunk: Buffer): void {
		const text = this.rest + chunk.toString("utf8");
		const cut = text.lastIndexOf("\n");
		if (cut < 0) {
			this.rest = text;
			return;
		}
		this.rest = text.slice(cut + 1);
		const whole = text.slice(0, cut + 1);
		if (this.onLine) for (const l of whole.split("\n")) if (l) this.onLine(l);
		this.ws.write(this.redact(whole));
	}
	end(): Promise<void> {
		if (this.rest) {
			this.onLine?.(this.rest);
			this.ws.write(this.redact(this.rest));
			this.rest = "";
		}
		return new Promise((resolve) => this.ws.end(resolve));
	}
}

/**
 * Unattended harness runs (plan 6 F2). The scheduler hands it brief and
 * event_wake jobs (startJob); start() opens an attempt whose token carries
 * only the spec's scopes and queues a `spawn` outbox row, and the spawn
 * handler launches `claude -p` / `codex exec` in its own process group
 * without waiting for it. The runner enforces the wall clock and (codex) the
 * token cap by killing the group, and when the process ends records session,
 * tokens, cost and the schema-checked output in one transaction.
 */
export class Runner implements DaemonModule, UnattendedRunner {
	readonly outboxHandlers: Record<string, OutboxHandler>;
	private readonly tokens = new Map<string, string>();
	/** budget_usd of each attempt started here, while it may still run (monthly cap). */
	private readonly budgets = new Map<string, number>();
	private readonly live = new Map<string, Live>();
	private readonly listeners = new Set<AttemptEndListener>();
	private stepReview: StepReview | undefined;
	private readonly o: RunnerOptions;
	/** H2: provenance check, rewrite and push of brief / event_wake outputs. */
	private readonly review: RunReview;
	private closed = false;

	constructor(
		private readonly svc: DaemonServices,
		o: RunnerOptions = {},
	) {
		this.o = o;
		this.review = new RunReview(svc);
		this.outboxHandlers = { spawn: (row) => this.onSpawn(row) };
	}

	/** The daemon's factory (DEFAULT_MODULES.runner). */
	static fromServices(svc: DaemonServices): Runner {
		return new Runner(svc);
	}

	private get home(): string {
		return this.svc.runtime.home;
	}

	private pluginDir(): string {
		return this.o.pluginDir ?? defaultPluginDir();
	}

	/** The houseview MCP server runs get (selfcheck starts the same one). */
	mcpServer(): { command: string; args: string[] } {
		return this.o.mcpServer ?? defaultMcpServer(this.pluginDir());
	}

	private log(event: Record<string, unknown>): void {
		try {
			const dir = join(this.home, "logs");
			mkdirSync(dir, { recursive: true });
			writeFileSync(
				join(dir, "runner.jsonl"),
				`${JSON.stringify(redactJson(this.svc, { at: isoUtc(this.svc.runtime.clock()), ...event }))}\n`,
				{ flag: "a", mode: 0o600 },
			);
		} catch {
			/* logging never fails a run */
		}
	}

	/**
	 * The harness and model of runs the daemon builds a spec for (briefs,
	 * workflow steps): the job payload's, else the runner options', else
	 * limits.yaml's (harnessFor).
	 */
	harnessFor(payload: unknown): { harness: HarnessName; model?: string } {
		return harnessFor(payload, this.svc.config?.config(), {
			...(this.o.harness && { harness: this.o.harness }),
			...(this.o.model && { model: this.o.model }),
		});
	}

	// ---- scheduler entry ----

	/**
	 * UnattendedRunner: brief and event_wake get a RunSpec and start; workflow
	 * jobs go to the coordinator (part G), which starts one run per step.
	 * Never throws, never waits for the harness.
	 */
	startJob(job: Job): void {
		if (job.kind === COST_JOB_KIND.workflow) {
			const wf = this.svc.workflows;
			if (wf === undefined) this.failUnstarted(job.id, "流程未启用", true);
			else
				try {
					wf.startJob(job);
				} catch (e) {
					this.log({ job: job.id, error: String(e) });
				}
			return;
		}
		let spec: RunSpec;
		try {
			const cfg = this.svc.config?.config();
			spec = specForJob(job, {
				...this.harnessFor(job.payload),
				limits: runLimits(cfg),
				today: etDate(this.svc.runtime.clock()),
			});
		} catch (e) {
			this.failUnstarted(job.id, (e as Error).message, true);
			return;
		}
		try {
			this.startRun(job.id, spec);
		} catch (e) {
			this.log({ job: job.id, error: String(e) });
		}
	}

	/** Ends a queued job with one failed attempt that never ran a process. */
	private failUnstarted(jobId: string, error: string, notify = false): void {
		const st = this.svc.state;
		if (st.getJob(jobId)?.status !== "queued") return;
		const a = st.beginJobRun(jobId);
		st.endJobRun(a.id, { outcome: "failed", error });
		this.log({ job: jobId, error });
		if (notify) this.notifyFailure(jobId, error);
	}

	/**
	 * The plan's `Runner.start` (renamed: `start()` is the DaemonModule hook).
	 * Opens an attempt for `jobId` (queued → running) with a token limited to
	 * `spec.scopes` and lasting the wall clock plus 5 minutes, and queues its
	 * `spawn` outbox row. The process starts when the dispatcher delivers the
	 * row. A spec that does not validate fails the job instead.
	 *
	 * Spend caps (plan 6 F3): the budget, wall clock and codex token cap are
	 * lowered to limits.yaml's per-run values; when this month's spend plus
	 * the budgets of runs still going plus this budget would pass
	 * `monthly_usd`, the job fails without starting and a system push says
	 * so (once a day). Nothing starts while the startup self-check (J1) is failed.
	 */
	startRun(jobId: string, raw: RunSpec): Attempt | null {
		// A failed security self-check means token scoping can't be trusted:
		// no unattended run starts, whoever asks (scheduler, jobs.run, workflows).
		if (this.svc.runtime.selfcheck?.ok === false) {
			this.failUnstarted(
				jobId,
				"开工安全自检没有通过，无人值守运行已暂停；用 houseview selfcheck 查看失败项，修好后重启 daemon",
			);
			return null;
		}
		const long = promptTooLong((raw as { prompt?: unknown }).prompt);
		if (long) {
			this.failUnstarted(jobId, long, true);
			return null;
		}
		const parsed = zRunSpec.safeParse(raw);
		if (!parsed.success) {
			this.failUnstarted(
				jobId,
				`运行参数不合法：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
				true,
			);
			return null;
		}
		const cfg = this.svc.config?.config();
		const lim = runLimits(cfg);
		const spec: RunSpec = {
			...parsed.data,
			budget_usd: Math.min(parsed.data.budget_usd, lim.per_run_usd),
			wall_clock_sec: Math.min(
				parsed.data.wall_clock_sec,
				lim.wall_clock_min * 60,
			),
			codex_token_cap: Math.min(
				parsed.data.codex_token_cap,
				lim.codex_tokens_per_run,
			),
		};
		if (this.overMonthlyCap(jobId, spec)) return null;
		if (spec.harness === "codex") {
			const why = this.codexPriceProblem(spec);
			if (why) {
				this.failUnstarted(jobId, why, true);
				return null;
			}
		}
		const { attempt, token } = this.svc.state.startAttempt(
			jobId,
			attemptOpts(spec),
		);
		this.tokens.set(attempt.id, token);
		this.budgets.set(attempt.id, spec.budget_usd);
		return attempt;
	}

	/** Budgets of attempts this runner started that are still running. */
	private reserved(): Decimal {
		let sum = new Decimal(0);
		for (const [id, b] of this.budgets) {
			if (this.svc.state.getAttempt(id)?.status === "running")
				sum = sum.plus(b);
			else this.budgets.delete(id);
		}
		return sum;
	}

	/**
	 * The monthly cap's arithmetic (plan 6 F3), the one place it is done:
	 * what this month's attempts cost (spentThisMonth), the budgets of the
	 * attempts this runner started that are still running, and the cap.
	 */
	monthlyRoom(): { spent: Decimal; reserved: Decimal; cap: number } {
		return {
			spent: spentThisMonth(
				this.svc.state,
				spendZone(this.svc),
				this.svc.runtime.clock(),
			),
			reserved: this.reserved(),
			cap: capOf(this.svc.config?.config()),
		};
	}

	/** True when this month's spend, the running budgets and `budget` together pass `monthly_usd`. */
	passesCap(budget: number): boolean {
		const r = this.monthlyRoom();
		return r.spent.plus(r.reserved).plus(budget).greaterThan(r.cap);
	}

	/**
	 * The budget reserved for a running attempt this runner started (what the
	 * monthly cap counts for it until it ends), else undefined.
	 */
	reservedFor(attemptId: string): number | undefined {
		return this.svc.state.getAttempt(attemptId)?.status === "running"
			? this.budgets.get(attemptId)
			: undefined;
	}

	/**
	 * True (and the job failed, the user told once a day) when starting a run
	 * with this budget could take the month past `monthly_usd`.
	 */
	private overMonthlyCap(jobId: string, spec: RunSpec): boolean {
		// a job not queued is startAttempt's error to report, as before
		if (this.svc.state.getJob(jobId)?.status !== "queued") return false;
		const now = this.svc.runtime.clock();
		const tz = spendZone(this.svc);
		const { spent, reserved, cap } = this.monthlyRoom();
		if (!spent.plus(reserved).plus(spec.budget_usd).greaterThan(cap))
			return false;
		const month = monthOf(now, tz);
		this.failUnstarted(
			jobId,
			`${MONTHLY_CAP_ERROR}：${month} 已花 $${usd2(spent)}（估算）${reserved.isZero() ? "" : `，运行中的预留 $${usd2(reserved)}`}，这次预算 $${spec.budget_usd}，每月上限 $${cap}，没有启动`,
		);
		const job = this.svc.state.getJob(jobId);
		if (job !== null) this.deliverEvent(job);
		try {
			pushSink(this.svc).enqueue(
				{
					kind: "system",
					title: "本月花费已到上限",
					body: `${month} 无人值守运行的花费（估算）加上这次的预算会超过每月上限 $${cap}，这次没有启动。本月剩下的额度放不下一次运行时，简报、事件评估和固定流程都会这样跳过（事件仍按固定格式提醒）。要继续，可以在对话里提高每月上限。`,
				},
				// one a day: the outbox drops the same key with the same text
				`spend-cap:${now.setZone(tz).toFormat("yyyy-MM-dd")}`,
				{ jobId },
			);
		} catch (e) {
			this.log({ job: jobId, error: `上限说明没有发出：${String(e)}` });
		}
		return true;
	}

	/** Why a codex run cannot start: no price for its model means no cost, so no budget. */
	private codexPriceProblem(spec: RunSpec): string | null {
		const file = this.o.pricesFile ?? defaultPricesFile();
		try {
			const p = loadPrices(file);
			const m = spec.model ?? p.default_model;
			return p.codex[m]
				? null
				: `codex 模型 ${m} 不在价格表 ${file} 里，花费没法估算，不启动`;
		} catch (e) {
			return `价格表读不了：${(e as Error).message}`;
		}
	}

	// ---- spawn ----

	/**
	 * The `spawn` outbox handler: launch and return. Never throws, so the
	 * dispatcher never re-delivers a row whose process may already run; an
	 * attempt no longer running (recovered as stale, finished) is skipped.
	 */
	private async onSpawn(row: OutboxRow): Promise<void> {
		const st = this.svc.state;
		const attemptId = row.attemptId;
		if (attemptId === null || this.closed) return;
		const a = st.getAttempt(attemptId);
		if (a?.status !== "running" || a.pid !== null || this.live.has(a.id))
			return;
		const token = this.tokens.get(a.id);
		this.tokens.delete(a.id);
		const parsed = zRunSpec.safeParse(
			(row.payload as { spec?: unknown })?.spec,
		);
		if (token === undefined || !parsed.success) {
			this.finishFailed(
				a,
				token === undefined
					? "运行令牌不在内存里（daemon 重启过），没有启动"
					: "spawn 行里的运行参数不合法",
			);
			return;
		}
		try {
			this.launch(a, parsed.data, token);
		} catch (e) {
			this.finishFailed(a, `启动失败：${(e as Error).message}`);
		}
	}

	private finishFailed(a: Attempt, error: string): void {
		const msg = redactText(this.svc, error);
		if (!this.svc.state.finishAttempt(a.id, { status: "failed", error: msg }))
			return;
		this.log({ job: a.jobId, attempt: a.n, error: msg });
		this.notifyFailure(a.jobId, msg);
		this.emit({
			jobId: a.jobId,
			attemptId: a.id,
			n: a.n,
			status: "failed",
			error: msg,
			sessionId: null,
			costUsd: null,
		});
	}

	/** The cwd of a resumed run: the work dir of the attempt that owns the session. */
	private resumeDir(jobId: string, spec: RunSpec, n: number): string {
		if (spec.resume_session) {
			const prev = this.svc.state
				.listAttempts(jobId)
				.find((x) => x.sessionId === spec.resume_session);
			if (prev) return workDir(this.home, jobId, prev.n);
		}
		return workDir(this.home, jobId, n);
	}

	private childEnv(spec: RunSpec): NodeJS.ProcessEnv {
		const env = harnessEnv(
			this.o.baseEnv ?? process.env,
			this.home,
			this.o.passEnv,
		);
		for (const k of Object.values(API_KEY_ENTRIES)) delete env[k.env];
		if (this.svc.config?.config().limits.auth === "api_key") {
			const k = API_KEY_ENTRIES[spec.harness];
			if (!this.svc.vault)
				throw new Error(`API key 模式需要 Vault（${k.entry}）`);
			env[k.env] = this.svc.vault.secrets.get(k.entry, "runner");
		}
		return env;
	}

	private launch(a: Attempt, spec: RunSpec, token: string): void {
		const home = this.home;
		const work = workDir(home, a.jobId, a.n);
		mkdirSync(work, { recursive: true, mode: 0o700 });
		const mcpEnv = { HOUSEVIEW_HOME: home, HOUSEVIEW_TOKEN: token };
		const server = this.mcpServer();
		const mcpConfigPath = join(work, "mcp.json");
		writeFileSync(
			mcpConfigPath,
			JSON.stringify({
				mcpServers: {
					houseview: {
						command: server.command,
						args: server.args,
						env: mcpEnv,
					},
				},
			}),
			{ mode: 0o600 },
		);
		const outputSchema = RUN_OUTPUT_SCHEMAS[spec.output_schema];
		const schemaPath = join(work, "output-schema.json");
		// codex's --output-schema goes to OpenAI strict structured outputs (strict-schema.ts)
		writeFileSync(
			schemaPath,
			JSON.stringify(
				strictOutputSchema(z.toJSONSchema(outputSchema, { io: "output" })),
			),
			{ mode: 0o600 },
		);
		// claude validates --json-schema with a draft-07 validator and rejects a schema that
		// declares draft 2020-12 ("no schema with key or ref"), so it gets a draft-07 copy.
		const schemaJson = JSON.stringify(
			z.toJSONSchema(outputSchema, { io: "output", target: "draft-07" }),
		);
		const skills = loadSkills(this.pluginDir(), spec.skills);
		const codexModel =
			spec.harness === "codex"
				? (spec.model ??
					loadPrices(this.o.pricesFile ?? defaultPricesFile()).default_model)
				: undefined;
		const ctx: ArgsContext = {
			mcpConfigPath,
			schemaPath,
			schemaJson,
			skillText: skills.text,
			workdir: work,
			mcp: { ...server, env: mcpEnv },
			...(codexModel ? { model: codexModel } : {}),
		};
		const args =
			spec.harness === "claude"
				? claudeRunArgs(spec, ctx)
				: codexRunArgs(spec, ctx);
		const env = this.childEnv(spec);
		// codex forwards these to the MCP server (env_vars); see CODEX_PASSED_ENV
		if (spec.harness === "codex")
			for (const k of CODEX_PASSED_ENV) env[k] = mcpEnv[k];
		const bin = this.o.bins?.[spec.harness] ?? spec.harness;
		const runSpec: RunSpec = codexModel ? { ...spec, model: codexModel } : spec;
		writeRunMeta(home, this.svc.state, a.jobId, {
			harness: spec.harness,
			model: runSpec.model ?? null,
			skills: skills.skills,
		});

		const dir = runDir(home, a.jobId);
		const outFile = createWriteStream(join(dir, `attempt-${a.n}.jsonl`), {
			mode: 0o600,
		});
		const errFile = createWriteStream(join(dir, `attempt-${a.n}.stderr`), {
			mode: 0o600,
		});
		const child = spawn(bin, args, {
			cwd: this.resumeDir(a.jobId, spec, a.n),
			env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let resolveDone: () => void = () => {};
		const live: Live = {
			attemptId: a.id,
			jobId: a.jobId,
			n: a.n,
			spec: runSpec,
			skills: skills.skills,
			child,
			pid: child.pid,
			out: [],
			outSize: 0,
			errTail: "",
			codexTokens: 0,
			kill: undefined,
			wall: undefined,
			killTimer: undefined,
			files: [outFile, errFile],
			spawnError: undefined,
			done: new Promise<void>((r) => {
				resolveDone = r;
			}),
		};
		this.live.set(a.id, live);
		const redact = (s: string) => redactText(this.svc, s);
		const outLines = new RedactedLines(outFile, redact, (line) =>
			this.meter(live, line),
		);
		const errLines = new RedactedLines(errFile, redact);
		child.stdout?.on("data", (b: Buffer) => {
			if (live.outSize < MAX_CAPTURE) {
				const keep = b.subarray(0, MAX_CAPTURE - live.outSize);
				live.out.push(keep);
				live.outSize += keep.length;
			}
			outLines.push(b);
		});
		child.stderr?.on("data", (b: Buffer) => {
			live.errTail = (live.errTail + b.toString("utf8")).slice(-8192);
			errLines.push(b);
		});
		child.on("error", (e) => {
			live.spawnError = e;
		});
		child.on("exit", () => {
			// reap anything the harness left in its group
			if (live.pid !== undefined) signalGroup(live.pid, "SIGTERM");
		});
		child.on("close", (code) => {
			if (live.wall) clearTimeout(live.wall);
			void Promise.all([outLines.end(), errLines.end()])
				.then(() => this.finalize(live, code))
				.catch((e) => this.log({ job: live.jobId, error: String(e) }))
				.finally(() => {
					this.live.delete(live.attemptId);
					resolveDone();
				});
		});
		crashPoint("after_spawn_before_pid");
		if (child.pid !== undefined) {
			this.svc.state.setAttemptPid(
				a.id,
				child.pid,
				processStartTime(child.pid),
			);
			live.wall = setTimeout(
				() => this.killRun(live, "timeout"),
				spec.wall_clock_sec * 1000,
			);
			live.wall.unref();
		}
	}

	/** codex: add each turn's tokens; over the cap, kill the run. */
	private meter(live: Live, line: string): void {
		if (live.spec.harness !== "codex" || live.kill) return;
		for (const ev of jsonLines(line)) {
			if (ev.type !== "turn.completed") continue;
			const u = rec(ev.usage);
			live.codexTokens += num(u.input_tokens) + num(u.output_tokens);
			if (live.codexTokens > live.spec.codex_token_cap)
				this.killRun(live, "tokens");
		}
	}

	private killRun(live: Live, why: KillReason): void {
		if (live.kill || live.pid === undefined) return;
		live.kill = why;
		const pid = live.pid;
		signalGroup(pid, "SIGTERM");
		live.killTimer = setTimeout(
			() => signalGroup(pid, "SIGKILL"),
			this.o.killGraceMs ?? KILL_GRACE_MS,
		);
		live.killTimer.unref();
	}

	// ---- end of a run ----

	private finalize(live: Live, code: number | null): void {
		const st = this.svc.state;
		const a = st.getAttempt(live.attemptId);
		if (a?.status !== "running") return; // settled elsewhere (cancelled job, recovery)
		const raw = Buffer.concat(live.out).toString("utf8");
		const spec = live.spec;
		let tokensIn = 0;
		let tokensOut = 0;
		let cost: number | null = null;
		let sessionId: string | null = null;
		let output: unknown;
		let error: string | null = null;
		let model: string | null = spec.model ?? null;

		if (spec.harness === "claude") {
			const { t, hasResult } = parseClaude(raw);
			tokensIn = t.tokens.input;
			tokensOut = t.tokens.output;
			model = t.model ?? model;
			// killed before its result: count the whole budget (an upper bound)
			cost = t.costUsd ?? (hasResult ? null : spec.budget_usd);
			for (const ev of jsonLines(raw)) {
				if (typeof ev.session_id === "string") sessionId ??= ev.session_id;
				if (ev.type === "result" && ev.structured_output !== undefined)
					output = ev.structured_output;
			}
			if (t.status !== "ok") error = `claude ${t.status}：${t.error ?? ""}`;
			else output ??= parseJson(t.answer);
		} else {
			const prices = loadPrices(this.o.pricesFile ?? defaultPricesFile());
			const m = spec.model ?? prices.default_model;
			const { t } = parseCodex(raw, prices.codex, m);
			tokensIn = t.tokens.input;
			tokensOut = t.tokens.output;
			cost = t.costUsd;
			model = m;
			for (const ev of jsonLines(raw))
				if (ev.type === "thread.started" && typeof ev.thread_id === "string")
					sessionId ??= ev.thread_id;
			if (t.status !== "ok") error = `codex ${t.status}：${t.error ?? ""}`;
			else output = dropNulls(parseJson(t.answer));
		}

		// The runner's own verdicts outrank what the stream says.
		if (live.kill === "timeout")
			error = `超时：超过墙钟上限 ${spec.wall_clock_sec} 秒，进程组已终止`;
		else if (live.kill === "tokens")
			error = `Codex token 超过上限 ${spec.codex_token_cap}（已用 ${live.codexTokens}），进程组已终止`;
		else if (live.kill === "stopped") error = "daemon 停止，运行被终止";
		else if (live.spawnError) error = `启动失败：${live.spawnError.message}`;
		else if (code !== 0)
			error = [
				`${spec.harness} 退出码 ${code}：${tailLines(live.errTail, 5)}`,
				error,
			]
				.filter(Boolean)
				.join("；");

		let valid: unknown;
		if (error === null) {
			const schema = RUN_OUTPUT_SCHEMAS[spec.output_schema];
			const r = schema.safeParse(output);
			if (!r.success)
				error = `输出不合 schema ${spec.output_schema}：${r.error.issues
					.slice(0, 5)
					.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
					.join("; ")}`;
			else {
				// What is checked and pushed is the redacted output, as stored.
				valid = redactJson(this.svc, r.data);
				writeAtomic(
					join(runDir(this.home, live.jobId), outputFile(live.n)),
					`${JSON.stringify(valid, null, 2)}\n`,
				);
			}
		}
		const msg = error === null ? undefined : redactText(this.svc, error);
		const post = this.postRun(live, valid, sessionId);
		const costUsd = cost !== null ? cost.toFixed(6) : null;
		const stepRewrite =
			post === null ? this.stepRewrite(live, valid, sessionId, costUsd) : null;
		const rewrite = post?.rewrite ?? stepRewrite;
		const finish = {
			status: msg === undefined ? ("succeeded" as const) : ("failed" as const),
			...(costUsd !== null ? { costUsd } : {}),
			...(msg !== undefined ? { error: msg } : {}),
			harness: spec.harness,
			model,
			tokensIn,
			tokensOut,
			costEstimated: true,
		};
		let settled = false;
		let next: { attempt: Attempt; token: string } | null = null;
		st.transaction(() => {
			// Ended elsewhere meanwhile (stop(), recovery): the output is not adopted.
			if (st.getAttempt(live.attemptId)?.status !== "running") return;
			if (sessionId) st.setAttemptSession(live.attemptId, sessionId);
			if (rewrite) {
				const r = st.followUpAttempt(
					live.attemptId,
					finish,
					attemptOpts(rewrite),
				);
				settled = r.settled;
				next = r.next;
			} else settled = st.finishAttempt(live.attemptId, finish);
		});
		writeRunMeta(this.home, st, live.jobId, {
			harness: spec.harness,
			model,
			skills: live.skills,
		});
		this.log({
			job: live.jobId,
			attempt: live.n,
			status: msg === undefined ? "succeeded" : "failed",
			...(msg ? { error: msg } : {}),
			...(post && !post.verdict.ok
				? { provenance_failures: post.verdict.failures.length }
				: {}),
		});
		// Ended elsewhere meanwhile (stop(), recovery): the output is not adopted.
		if (!settled) return;
		const ended: AttemptEnd = {
			jobId: live.jobId,
			attemptId: live.attemptId,
			n: live.n,
			status: msg === undefined ? "succeeded" : "failed",
			...(msg === undefined ? { output: valid } : { error: msg }),
			sessionId,
			costUsd,
		};
		if (msg !== undefined) {
			this.notifyFailure(live.jobId, msg);
			this.emit(ended);
			return;
		}
		if (stepRewrite) {
			const n = next as { attempt: Attempt; token: string } | null;
			if (n !== null) {
				this.tokens.set(n.attempt.id, n.token);
				this.budgets.set(n.attempt.id, stepRewrite.budget_usd);
				this.log({ job: live.jobId, attempt: n.attempt.n, rewrite: live.n });
			}
			try {
				this.stepReview?.rewriteStarted(
					live.jobId,
					live.attemptId,
					n?.attempt ?? null,
				);
			} catch (e) {
				this.log({ job: live.jobId, error: `rewriteStarted: ${String(e)}` });
			}
			return;
		}
		const job = post === null ? null : st.getJob(live.jobId);
		if (post === null || job === null) {
			this.emit(ended);
			return;
		}
		if (post.rewrite) {
			const n = next as { attempt: Attempt; token: string } | null;
			if (n === null) return; // cancelled meanwhile
			this.tokens.set(n.attempt.id, n.token);
			this.budgets.set(n.attempt.id, post.rewrite.budget_usd);
			this.review.markRewriting(job, live.n, post.verdict);
			this.log({ job: live.jobId, attempt: n.attempt.n, rewrite: live.n });
			return;
		}
		try {
			this.review.deliver(job, live.n, valid, post.verdict);
		} catch (e) {
			this.log({ job: live.jobId, error: `推送没有发出：${String(e)}` });
		}
		this.emit(ended);
	}

	/**
	 * A workflow step's schema-valid output goes to the StepReview hook,
	 * which may ask for one rewrite on the same session (null: adopt it).
	 */
	private stepRewrite(
		live: Live,
		valid: unknown,
		sessionId: string | null,
		costUsd: string | null,
	): RunSpec | null {
		if (valid === undefined || this.closed || this.stepReview === undefined)
			return null;
		if (this.svc.state.getJob(live.jobId)?.kind !== WORKFLOW_STEP_KIND)
			return null;
		try {
			return this.stepReview.rewriteFor({
				jobId: live.jobId,
				attemptId: live.attemptId,
				n: live.n,
				output: valid,
				sessionId,
				costUsd,
				spec: live.spec,
			});
		} catch (e) {
			this.log({ job: live.jobId, error: `步骤核对没有完成：${String(e)}` });
			return null;
		}
	}

	/** Sets the workflow coordinator's StepReview hook; returns the function that unsets it. */
	reviewSteps(r: StepReview): () => void {
		this.stepReview = r;
		return () => {
			if (this.stepReview === r) this.stepReview = undefined;
		};
	}

	/**
	 * Plan 6 H2, the seam after a run: a brief or event_wake output that
	 * passed its schema goes through the provenance check. A failure on a job
	 * not rewritten yet asks for one rewrite: the same spec with the rewrite
	 * prompt, resuming this attempt's session (none: no rewrite, the output is
	 * sent unverified). Null for any other job or output.
	 */
	private postRun(
		live: Live,
		valid: unknown,
		sessionId: string | null,
	): { verdict: Verdict; rewrite: RunSpec | null } | null {
		if (valid === undefined) return null;
		const job = this.svc.state.getJob(live.jobId);
		if (job === null || !this.review.handles(job)) return null;
		try {
			const r = this.review.review(job, live.n, valid);
			let rewrite: RunSpec | null =
				r.rewrite !== null && sessionId !== null && !this.closed
					? { ...live.spec, prompt: r.rewrite, resume_session: sessionId }
					: null;
			// A rewrite is a run too: past the monthly cap the output goes out unverified.
			if (rewrite !== null && this.passesCap(rewrite.budget_usd)) {
				this.log({
					job: live.jobId,
					rewrite: "skipped",
					reason: "monthly cap",
				});
				rewrite = null;
			}
			return { verdict: r.verdict, rewrite };
		} catch (e) {
			this.log({ job: live.jobId, error: `出处核对没有完成：${String(e)}` });
			return {
				verdict: {
					ok: false,
					checked: 0,
					failures: [
						{
							where: "核对",
							status: "check_error",
							detail: String(e).slice(0, 500),
						},
					],
				},
				rewrite: null,
			};
		}
	}

	/**
	 * An event wake that did not run still delivers its event, in the fixed
	 * format the scheduler uses when no agent is woken (same outbox key, so
	 * never twice).
	 */
	private deliverEvent(job: Job): void {
		const hit = (job.payload as { event?: EventHit } | null)?.event;
		if (job.kind !== COST_JOB_KIND.event_wake || !hit?.title) return;
		try {
			const m: AlertMessage = {
				kind: "event",
				title: hit.title,
				body: hit.body ?? "",
				refs: hit.refs ?? [],
			};
			pushSink(this.svc).enqueue(m, `event:${hit.key}`, {
				countsTowardCap: true,
				jobId: job.id,
			});
		} catch (e) {
			this.log({ job: job.id, error: `事件提醒没有发出：${String(e)}` });
		}
	}

	/** Tell listeners an attempt ended; a listener's throw is logged, never raised. */
	private emit(e: AttemptEnd): void {
		for (const fn of this.listeners)
			try {
				fn(e);
			} catch (err) {
				this.log({ job: e.jobId, error: `onAttemptEnd: ${String(err)}` });
			}
	}

	/**
	 * Called after each attempt this runner started ends (the workflow
	 * coordinator's step results). Returns the unsubscribe function.
	 */
	onAttemptEnd(fn: AttemptEndListener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/**
	 * Ends a running attempt now (failed, `error`) and kills its process group
	 * if it has one; whatever the process writes afterwards is dropped. A run
	 * killed before its result is charged its whole budget, as a timeout is.
	 * Listeners are not told: the caller decided. False when it was not running.
	 */
	stop(attemptId: string, error: string): boolean {
		const live = this.live.get(attemptId);
		const spawn = this.svc.state
			.outboxList("spawn")
			.find((r) => r.attemptId === attemptId);
		const specBudget =
			live?.spec.budget_usd ??
			zRunSpec.safeParse((spawn?.payload as { spec?: unknown })?.spec).data
				?.budget_usd;
		const started = live !== undefined;
		const ok = this.svc.state.finishAttempt(attemptId, {
			status: "failed",
			error: redactText(this.svc, error),
			...(started && specBudget !== undefined
				? { costUsd: specBudget.toFixed(6), costEstimated: true }
				: {}),
		});
		this.tokens.delete(attemptId);
		if (live) {
			this.killRun(live, "stopped");
			if (ok)
				writeRunMeta(this.home, this.svc.state, live.jobId, {
					harness: live.spec.harness,
					model: live.spec.model ?? null,
					skills: live.skills,
				});
		}
		return ok;
	}

	/** A failed unattended run is pushed as a system message (〔我定〕23: no automatic re-run). */
	private notifyFailure(jobId: string, error: string): void {
		const job = this.svc.state.getJob(jobId);
		if (job === null || job.status === "queued") return;
		// A workflow step's failure is the coordinator's to report, once per run.
		if (job.kind === WORKFLOW_STEP_KIND) return;
		// A live self-check reports to whoever ran it, not by push.
		if (job.kind === SELFCHECK_LIVE_JOB_KIND) return;
		// H2: a failed rewrite still sends the first output, marked unverified.
		const last = this.svc.state.listAttempts(jobId).at(-1);
		try {
			if (last && this.review.deliverEarlier(job, last.n, error)) return;
		} catch (e) {
			this.log({ job: jobId, error: `第一次的结果没有发出：${String(e)}` });
		}
		const label = KIND_LABEL[job.kind] ?? job.kind;
		const how = { schedule: "定时", event: "事件触发", manual: "手动" }[
			jobTrigger(job.payload)
		];
		this.deliverEvent(job);
		try {
			pushSink(this.svc).enqueue(
				{
					kind: "system",
					title: `${label}没有完成`,
					body: `${how ? `${how}的` : ""}${label}运行失败：${error.slice(0, 500)}\n不会自动重跑；需要时请手动再跑一次。`,
				},
				`run-failed:${jobId}`,
				{ jobId },
			);
		} catch (e) {
			this.log({ job: jobId, error: `推送失败说明没有发出：${String(e)}` });
		}
	}

	// ---- module lifecycle ----

	/**
	 * Reports the unattended runs a restart ended (recover() left a
	 * RECOVERED_FAILED marker for each job it failed), once: an interrupted
	 * provenance rewrite still sends the first output, marked unverified
	 * (RunReview.deliverEarlier); any other interrupted brief, event wake or
	 * workflow gets the usual failure push (〔我定〕23, no re-run), except a
	 * workflow whose wait for an answer had already run out: the coordinator
	 * pushes that it expired. The marker goes after the push is queued; a
	 * crash in between queues the same push again, which the outbox key drops.
	 */
	start(): void {
		const st = this.svc.state;
		for (const { key } of st.kvList(RECOVERED_FAILED)) {
			const jobId = key.slice(RECOVERED_FAILED.length);
			const job = st.getJob(jobId);
			if (
				job !== null &&
				job.status === "failed" &&
				job.kind in KIND_LABEL &&
				!(
					job.kind === COST_JOB_KIND.workflow && expiredBeforeRestart(st, jobId)
				)
			)
				this.notifyFailure(jobId, RESTART_ERROR);
			st.kvDelete(key);
		}
	}

	/** Running attempts' process ids (tests, selfcheck). */
	running(): { attemptId: string; pid: number | undefined }[] {
		return [...this.live.values()].map((l) => ({
			attemptId: l.attemptId,
			pid: l.pid,
		}));
	}

	/** Resolves once every run started so far has been recorded (tests). */
	async idle(): Promise<void> {
		while (this.live.size > 0)
			await Promise.all([...this.live.values()].map((l) => l.done));
	}

	/** Kills every running harness group and records those attempts as failed. */
	async close(): Promise<void> {
		this.closed = true;
		const runs = [...this.live.values()];
		for (const l of runs) this.killRun(l, "stopped");
		await Promise.all(runs.map((l) => l.done));
	}
}

/** node <pluginDir>/server/houseview-mcp.mjs, the plugin's bundled shim. */
export function defaultMcpServer(pluginDir = defaultPluginDir()): {
	command: string;
	args: string[];
} {
	return {
		command: process.execPath,
		args: [join(pluginDir, "server", "houseview-mcp.mjs")],
	};
}

/** startAttempt options of a run: its scopes, a token for the wall clock plus slack, its spawn row. */
function attemptOpts(spec: RunSpec) {
	return {
		scopes: spec.scopes,
		ttlSec: Math.min(spec.wall_clock_sec + TOKEN_SLACK_SEC, TOKEN_TTL_MAX_SEC),
		spawn: { spec },
	};
}

function parseJson(s: string): unknown {
	try {
		return JSON.parse(s);
	} catch {
		return undefined;
	}
}
