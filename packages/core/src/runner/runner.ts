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
import { z } from "zod";
import { COST_JOB_KIND } from "../config/cost.js";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import { WORKFLOW_STEP_KIND } from "../orchestrator/workflow.js";
import type { EventHit } from "../scheduler/events.js";
import { type AlertMessage, pushSink } from "../scheduler/push.js";
import type { UnattendedRunner } from "../scheduler/scheduler.js";
import type { OutboxHandler } from "../state/dispatch.js";
import type { OutboxRow } from "../state/queues.js";
import type { Attempt, Job } from "../state/store.js";
import { isoUtc } from "../time.js";
import { redactJson, redactText } from "../vault/redact.js";
import { type ArgsContext, claudeRunArgs, codexRunArgs } from "./args.js";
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
import { runLimits, specForJob } from "./spec.js";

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
	/** Harness and model for jobs the runner builds a spec for (default claude, its default model). */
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
	private readonly live = new Map<string, Live>();
	private readonly listeners = new Set<AttemptEndListener>();
	private readonly o: RunnerOptions;
	private closed = false;

	constructor(
		private readonly svc: DaemonServices,
		o: RunnerOptions = {},
	) {
		this.o = o;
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

	private mcpServer(): { command: string; args: string[] } {
		return (
			this.o.mcpServer ?? {
				command: process.execPath,
				args: [join(this.pluginDir(), "server", "houseview-mcp.mjs")],
			}
		);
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

	/** The harness and model of runs the daemon builds a spec for (briefs, workflow steps). */
	defaultHarness(): { harness: HarnessName; model?: string } {
		return {
			harness: this.o.harness ?? "claude",
			...(this.o.model ? { model: this.o.model } : {}),
		};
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
			spec = specForJob(job, {
				harness: this.o.harness ?? "claude",
				...(this.o.model ? { model: this.o.model } : {}),
				limits: runLimits(this.svc.config?.config()),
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
	 */
	startRun(jobId: string, raw: RunSpec): Attempt | null {
		const parsed = zRunSpec.safeParse(raw);
		if (!parsed.success) {
			this.failUnstarted(
				jobId,
				`运行参数不合法：${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
				true,
			);
			return null;
		}
		const spec = parsed.data;
		if (spec.harness === "codex") {
			const why = this.codexPriceProblem(spec);
			if (why) {
				this.failUnstarted(jobId, why, true);
				return null;
			}
		}
		const { attempt, token } = this.svc.state.startAttempt(jobId, {
			scopes: spec.scopes,
			ttlSec: Math.min(
				spec.wall_clock_sec + TOKEN_SLACK_SEC,
				TOKEN_TTL_MAX_SEC,
			),
			spawn: { spec },
		});
		this.tokens.set(attempt.id, token);
		return attempt;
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
		const schemaJson = JSON.stringify(
			z.toJSONSchema(RUN_OUTPUT_SCHEMAS[spec.output_schema], { io: "output" }),
		);
		const schemaPath = join(work, "output-schema.json");
		writeFileSync(schemaPath, schemaJson, { mode: 0o600 });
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
			else output = parseJson(t.answer);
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

		let adoptedOutput: unknown;
		if (error === null) {
			const schema = RUN_OUTPUT_SCHEMAS[spec.output_schema];
			const r = schema.safeParse(output);
			if (!r.success)
				error = `输出不合 schema ${spec.output_schema}：${r.error.issues
					.slice(0, 5)
					.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
					.join("; ")}`;
			else {
				adoptedOutput = redactJson(this.svc, r.data);
				writeAtomic(
					join(runDir(this.home, live.jobId), outputFile(live.n)),
					`${JSON.stringify(adoptedOutput, null, 2)}\n`,
				);
			}
		}
		const msg = error === null ? undefined : redactText(this.svc, error);
		const costUsd = cost !== null ? cost.toFixed(6) : null;
		const adopted = st.transaction(() => {
			if (st.getAttempt(live.attemptId)?.status !== "running") return false;
			if (sessionId) st.setAttemptSession(live.attemptId, sessionId);
			return st.finishAttempt(live.attemptId, {
				status: msg === undefined ? "succeeded" : "failed",
				...(costUsd !== null ? { costUsd } : {}),
				...(msg !== undefined ? { error: msg } : {}),
				harness: spec.harness,
				model,
				tokensIn,
				tokensOut,
				costEstimated: true,
			});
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
		});
		// Ended elsewhere meanwhile (stop(), recovery): the output is not adopted.
		if (!adopted) return;
		if (msg !== undefined) this.notifyFailure(live.jobId, msg);
		this.emit({
			jobId: live.jobId,
			attemptId: live.attemptId,
			n: live.n,
			status: msg === undefined ? "succeeded" : "failed",
			...(msg === undefined ? { output: adoptedOutput } : { error: msg }),
			sessionId,
			costUsd,
		});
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
		const label = KIND_LABEL[job.kind] ?? job.kind;
		const how = { schedule: "定时", event: "事件触发", manual: "手动" }[
			jobTrigger(job.payload)
		];
		const sink = pushSink(this.svc);
		// A failed event wake still delivers the event, in the fixed format the
		// scheduler uses when no agent is woken (same outbox key, so never twice).
		const hit = (job.payload as { event?: EventHit } | null)?.event;
		if (job.kind === COST_JOB_KIND.event_wake && hit?.title) {
			try {
				const m: AlertMessage = {
					kind: "event",
					title: hit.title,
					body: hit.body ?? "",
					refs: hit.refs ?? [],
				};
				sink.enqueue(m, `event:${hit.key}`, { countsTowardCap: true, jobId });
			} catch (e) {
				this.log({ job: jobId, error: `事件提醒没有发出：${String(e)}` });
			}
		}
		try {
			sink.enqueue(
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

function parseJson(s: string): unknown {
	try {
		return JSON.parse(s);
	} catch {
		return undefined;
	}
}
