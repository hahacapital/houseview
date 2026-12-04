import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	CONFIG_FILE_NAMES,
	type ConfigSnapshot,
	type UtcString,
} from "@houseview/protocol";
import type { DateTime } from "luxon";
import { COST_JOB_KIND, scheduleZone } from "../config/cost.js";
import { checkCron, firesBetween } from "../config/schedule.js";
import { defaultsFor } from "../config/store.js";
import { crashPoint } from "../daemon/crash.js";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import {
	DEFAULT_MAX_ATTEMPTS,
	IN_PROCESS_JOBS,
	type InProcessJob,
	type IntradayFetch,
	JOB_MAX_ATTEMPTS,
	JOBS_NEEDING_SECRETS,
	type JobEnv,
	type JobResult,
} from "../jobs/registry.js";
import type { SyncDeps } from "../jobs/sync.js";
import { AGENT_CONNECTOR_JOB, connectorIdOf } from "../sandbox/agent.js";
import { EnvSecretProvider } from "../secrets.js";
import type { InboxRow } from "../state/queues.js";
import type { Job } from "../state/store.js";
import { isoUtc, parseUtc } from "../time.js";
import { VaultLocked } from "../vault/store.js";
import { handleEventHit } from "./events.js";
import { type AlertMessage, pushSink } from "./push.js";
import { SYSTEM_SCHEDULE } from "./system.js";

/** How often the daemon looks for due timers, inbox rows and queued jobs. */
export const SCHEDULER_TICK_MS = 15_000;
/** jobs.run waits at most this long (plan 6 E1). */
export const JOBS_RUN_TIMEOUT_MS = 10 * 60_000;
/** A gap longer than this is treated as this long when looking for missed fires. */
const MAX_GAP_DAYS = 8;
/** Task id prefix of an installed agent connector; never collides with slugs or "sys:". */
export const CONNECTOR_TASK_PREFIX = "conn:";
/**
 * Catch-up window of a connector run. A run fetches from the last stored
 * observation, so one late run after downtime is harmless and fills the gap.
 */
export const CONNECTOR_CATCHUP_MINUTES = 24 * 60;

const LAST_TICK = "scheduler:last_tick";
const TASK_SIGS = "scheduler:tasks";
const notBeforeKey = (jobId: string) => `job:${jobId}:not_before`;

/** Unattended job kinds, handed to part F's runner (COST_JOB_KIND). */
export const UNATTENDED_KINDS: ReadonlySet<string> = new Set(
	Object.values(COST_JOB_KIND),
);

/**
 * What part F's runner provides (DaemonServices.runner). The scheduler hands
 * it each queued brief / workflow / event_wake job once per daemon process;
 * startJob must move the job out of `queued` (startAttempt) or settle it, and
 * fill attempts.cost_usd. The job's payload says why it runs:
 * - brief / workflow: {trigger: "schedule", schedule_id, fire, args} (args as in schedules.yaml)
 *   or {trigger: "manual", args} from jobs.run;
 * - event_wake: {trigger: "event", event: EventHit} (scheduler/events.ts),
 *   EventHit.prompt being the event description for the agent.
 */
export interface UnattendedRunner {
	startJob(job: Job): void | Promise<void>;
}

/** Handles one claimed inbox row of a source registered by another part (e.g. D2's "telegram"). */
export type InboxHandler = (row: InboxRow) => void | Promise<void>;

export interface SchedulerOptions {
	tickMs?: number;
	/** Replaces IN_PROCESS_JOBS entries (tests). */
	jobs?: Record<string, InProcessJob>;
	/** Sync seams: connectors, secrets (default: the vault, else the environment). */
	sync?: Partial<Pick<SyncDeps, "connectors" | "eventConnectors" | "secrets">>;
	/** Intraday quotes for the event scan (default: Yahoo). */
	intraday?: IntradayFetch;
}

interface Task {
	id: string;
	cron: string;
	tz: string;
	catchupMinutes: number;
	/** The inbox payload a fire writes. */
	payload: TaskFire;
}

/** The payload of a `schedule` inbox row. */
export type TaskFire =
	| { task: string; chain: readonly string[] }
	| { task: string; job: string; args?: unknown; schedule_id?: string };

/** The payload of a chain step job. */
interface ChainPayload {
	chain: readonly string[];
	step: number;
	/** The inbox event key that started the chain. */
	base: string;
	fire: string;
}

const taskSig = (t: Task) => `${t.cron}|${t.tz}`;

function machineZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function defaultConfig(): ConfigSnapshot {
	return Object.fromEntries(
		CONFIG_FILE_NAMES.map((f) => [f, defaultsFor(f)]),
	) as unknown as ConfigSnapshot;
}

function isChain(p: unknown): p is ChainPayload {
	return (
		p !== null &&
		typeof p === "object" &&
		Array.isArray((p as ChainPayload).chain) &&
		typeof (p as ChainPayload).step === "number"
	);
}

/**
 * The daemon's timers and job loop (plan 6 E2). Each tick:
 * 1. writes every due timer fire into the inbox (`schedule`, `<task>@<fire>`),
 *    in one transaction with the last-tick mark, so a crash never loses or
 *    repeats a fire;
 * 2. turns claimed inbox rows into jobs (keyed by the inbox key, so a row
 *    processed twice still makes one job), event alerts, rule pushes;
 * 3. runs due in-process jobs one at a time, and hands unattended ones to the runner.
 */
export class Scheduler implements DaemonModule {
	private readonly jobs: Record<string, InProcessJob>;
	private readonly inboxHandlers = new Map<string, InboxHandler>();
	private readonly handed = new Set<string>();
	private serial: Promise<unknown> = Promise.resolve();
	private timer: NodeJS.Timeout | undefined;
	private stepping: Promise<void> | undefined;
	private closed = false;
	private waitingVault = false;
	private unsubscribe: (() => void) | undefined;
	/** `<connector>|<cron>` already logged as invalid, so a bad cron is logged once. */
	private readonly badCrons = new Set<string>();

	constructor(
		private readonly svc: DaemonServices,
		private readonly o: SchedulerOptions = {},
	) {
		this.jobs = { ...IN_PROCESS_JOBS, ...o.jobs };
		// A task added or changed by a config change starts at that moment.
		this.unsubscribe = svc.config?.store?.onReload(() => {
			try {
				this.noteTasks(this.svc.runtime.clock());
			} catch (e) {
				this.log({ error: String(e) });
			}
		});
	}

	/** The daemon's factory (DEFAULT_MODULES.scheduler). */
	static fromServices(svc: DaemonServices): Scheduler {
		return new Scheduler(svc);
	}

	// ---- configuration ----

	private config(): ConfigSnapshot {
		return this.svc.config?.config() ?? defaultConfig();
	}

	private scheduleZone(cfg: ConfigSnapshot): string {
		return scheduleZone(cfg, this.svc.config?.localZone ?? machineZone());
	}

	/** System timers, the enabled schedules.yaml items and installed agent connectors. */
	tasks(cfg = this.config()): Task[] {
		const zone = this.scheduleZone(cfg);
		const sys: Task[] = SYSTEM_SCHEDULE.map((t) => ({
			id: t.id,
			cron: t.cron,
			tz: t.zone === "schedule" ? zone : t.zone,
			catchupMinutes: t.catchupMinutes,
			payload:
				"chain" in t.start
					? { task: t.id, chain: t.start.chain }
					: { task: t.id, job: t.start.job },
		}));
		const user: Task[] = cfg.schedules.items
			.filter((s) => s.enabled)
			.map((s) => ({
				id: s.id,
				cron: s.cron,
				tz: zone,
				catchupMinutes: s.catchup_minutes,
				payload: {
					task: s.id,
					job: s.kind,
					schedule_id: s.id,
					args: s.args,
				},
			}));
		return [...sys, ...user, ...this.connectorTasks(cfg, zone)];
	}

	/**
	 * One task per enabled sources.yaml agent connector, on its schedule_cron
	 * in the schedules zone. A cron the scheduler cannot parse skips that
	 * connector (logged once) instead of failing every tick.
	 */
	private connectorTasks(cfg: ConfigSnapshot, zone: string): Task[] {
		const out: Task[] = [];
		for (const c of cfg.sources.agent_connectors) {
			if (!c.enabled) continue;
			try {
				checkCron(c.schedule_cron);
			} catch (e) {
				const k = `${c.id}|${c.schedule_cron}`;
				if (!this.badCrons.has(k)) {
					this.badCrons.add(k);
					this.log({
						task: `${CONNECTOR_TASK_PREFIX}${c.id}`,
						error: `连接器 ${c.id} 的 schedule_cron 无效，不会定时运行：${e instanceof Error ? e.message : String(e)}`,
					});
				}
				continue;
			}
			const id = `${CONNECTOR_TASK_PREFIX}${c.id}`;
			out.push({
				id,
				cron: c.schedule_cron,
				tz: zone,
				catchupMinutes: CONNECTOR_CATCHUP_MINUTES,
				payload: {
					task: id,
					job: AGENT_CONNECTOR_JOB,
					args: { connector_id: c.id },
				},
			});
		}
		return out;
	}

	/** Register the handler for an inbox source another part writes (D2: "telegram"). */
	registerInboxHandler(source: string, fn: InboxHandler): void {
		this.inboxHandlers.set(source, fn);
	}

	// ---- environment for jobs ----

	private log(event: Record<string, unknown>): void {
		try {
			const dir = join(this.svc.runtime.home, "logs");
			mkdirSync(dir, { recursive: true });
			appendFileSync(
				join(dir, "scheduler.jsonl"),
				`${JSON.stringify({ at: isoUtc(this.svc.runtime.clock()), ...event })}\n`,
			);
		} catch {
			/* logging never fails a job */
		}
	}

	env(): JobEnv {
		const svc = this.svc;
		const sync: SyncDeps = {
			home: svc.runtime.home,
			series: svc.ctx.series,
			events: svc.ctx.events,
			ledger: svc.ctx.ledger,
			secrets:
				this.o.sync?.secrets ?? svc.vault?.secrets ?? new EnvSecretProvider(),
			clock: svc.runtime.clock,
			warn: (message) => this.log({ warn: message }),
			...(this.o.sync?.connectors
				? { connectors: this.o.sync.connectors }
				: {}),
			...(this.o.sync?.eventConnectors
				? { eventConnectors: this.o.sync.eventConnectors }
				: {}),
		};
		return {
			sync,
			push: pushSink(svc),
			log: (e) => this.log(e),
			...(this.o.intraday ? { intraday: this.o.intraday } : {}),
		};
	}

	private runner(): UnattendedRunner | undefined {
		const r = this.svc.runner as Partial<UnattendedRunner> | undefined;
		return typeof r?.startJob === "function"
			? (r as UnattendedRunner)
			: undefined;
	}

	/** Whether brief / event_wake runs can start (part F wired in). */
	runnerAvailable(): boolean {
		return this.runner() !== undefined;
	}

	/** Whether `job` reads vault secrets, so must wait while the vault is locked. */
	private needsSecrets(job: Job): boolean {
		if (JOBS_NEEDING_SECRETS.has(job.kind)) return true;
		if (job.kind !== AGENT_CONNECTOR_JOB) return false;
		const id = connectorIdOf(job.payload);
		return id !== undefined && this.svc.connectors?.needsSecrets(id) === true;
	}

	private vaultBlocks(): boolean {
		const v = this.svc.vault;
		return v?.locked === true && existsSync(v.path);
	}

	// ---- 1. timers → inbox ----

	/**
	 * Write the fires in (last tick, now] into the inbox; returns how many rows
	 * were written. After downtime only the latest missed fire of a task is
	 * written, and only within its catch-up window. A task not seen before
	 * (new, or its cron or zone changed) starts at `now`.
	 */
	tick(now: DateTime = this.svc.runtime.clock()): number {
		const st = this.svc.state;
		const cfg = this.config();
		const lastRaw = st.kvGet(LAST_TICK);
		const nowIso = isoUtc(now);
		if (lastRaw === null) {
			st.transaction(() => {
				st.kvSet(LAST_TICK, nowIso);
				this.noteTasks(now, cfg);
			});
			return 0;
		}
		const last = parseUtc(lastRaw);
		if (now <= last) return 0;
		const known = this.knownTasks();
		const floor = now.minus({ days: MAX_GAP_DAYS });
		const writes: { key: string; payload: unknown }[] = [];
		for (const t of this.tasks(cfg)) {
			const k = known[t.id];
			// New, or its cron or zone changed, and not yet noted: from now on.
			if (k === undefined || k.sig !== taskSig(t)) continue;
			if (t.id === "sys:event_scan" && !cfg.push.event_alerts.enabled) continue;
			let from = parseUtc(k.since) > last ? parseUtc(k.since) : last;
			if (from < floor) from = floor;
			let fires: DateTime[];
			try {
				fires = firesBetween(t.cron, t.tz, from, now);
			} catch (e) {
				this.log({ task: t.id, error: String(e) });
				continue;
			}
			const f = fires.at(-1);
			if (f === undefined) continue;
			const fire = isoUtc(f);
			const inWindow = now.diff(f, "minutes").minutes <= t.catchupMinutes;
			const missed = fires.length - (inWindow ? 1 : 0);
			if (missed > 0)
				this.log({
					task: t.id,
					missed,
					note: `错过 ${missed} 次${inWindow ? `，补跑 ${fire}` : ""}`,
				});
			if (inWindow)
				writes.push({
					key: `${t.id}@${fire}`,
					payload: { ...t.payload, fire },
				});
		}
		let n = 0;
		st.transaction(() => {
			for (const w of writes)
				if (st.inboxPut("schedule", w.key, w.payload)) n++;
			st.kvSet(LAST_TICK, nowIso);
			this.noteTasks(now, cfg);
		});
		if (n > 0) crashPoint("after_schedule_inbox");
		return n;
	}

	private knownTasks(): Record<string, { sig: string; since: UtcString }> {
		return JSON.parse(this.svc.state.kvGet(TASK_SIGS) ?? "{}");
	}

	/**
	 * Remember the current tasks; one not seen before (or whose cron or zone
	 * changed) counts its fires from `now`, so a new schedule never catches up.
	 */
	noteTasks(now: DateTime, cfg = this.config()): void {
		const known = this.knownTasks();
		const next: Record<string, { sig: string; since: UtcString }> = {};
		for (const t of this.tasks(cfg)) {
			const k = known[t.id];
			next[t.id] =
				k !== undefined && k.sig === taskSig(t)
					? k
					: { sig: taskSig(t), since: isoUtc(now) };
		}
		this.svc.state.kvSet(TASK_SIGS, JSON.stringify(next));
	}

	// ---- 2. inbox → jobs ----

	/** Claim and handle inbox rows of the sources this daemon knows; returns how many. */
	async processInbox(limit = 50): Promise<number> {
		const st = this.svc.state;
		const rows = st.inboxClaim(limit, [
			"schedule",
			"event",
			"rule",
			...this.inboxHandlers.keys(),
		]);
		for (const row of rows) {
			try {
				await this.handleRow(row);
				st.inboxDone(row.id);
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				this.log({ inbox: row.eventKey, error: msg });
				st.inboxDone(row.id, msg.slice(0, 500));
			}
		}
		return rows.length;
	}

	private async handleRow(row: InboxRow): Promise<void> {
		const st = this.svc.state;
		switch (row.source) {
			case "schedule": {
				const p = row.payload as TaskFire & { fire: string };
				if ("chain" in p) {
					this.enqueueChainStep({
						chain: p.chain,
						step: 0,
						base: row.eventKey,
						fire: p.fire,
					});
				} else if (UNATTENDED_KINDS.has(p.job)) {
					st.enqueueJob({
						kind: p.job,
						key: row.eventKey,
						payload: {
							trigger: "schedule",
							schedule_id: p.schedule_id ?? p.task,
							fire: p.fire,
							args: p.args ?? {},
						},
						maxAttempts: 1, // 〔我定〕23: never re-run on failure
					});
				} else {
					st.enqueueJob({
						kind: p.job,
						key: row.eventKey,
						payload: {
							fire: p.fire,
							...(p.args !== undefined && { args: p.args }),
						},
						maxAttempts: JOB_MAX_ATTEMPTS[p.job] ?? DEFAULT_MAX_ATTEMPTS,
					});
				}
				return;
			}
			case "event":
				handleEventHit(this.svc, row, this.env(), this.runnerAvailable());
				return;
			case "rule": {
				const p = row.payload as { message: AlertMessage };
				this.env().push.enqueue(p.message, row.eventKey, {
					countsTowardCap: true,
				});
				return;
			}
			default: {
				const h = this.inboxHandlers.get(row.source);
				if (h === undefined) throw new Error(`no handler for ${row.source}`);
				await h(row);
			}
		}
	}

	private enqueueChainStep(p: ChainPayload, parentId?: string): Job | null {
		const kind = p.chain[p.step];
		if (kind === undefined) return null;
		return this.svc.state.enqueueJob({
			kind,
			key: `${p.base}/${kind}`,
			payload: p,
			maxAttempts: JOB_MAX_ATTEMPTS[kind] ?? DEFAULT_MAX_ATTEMPTS,
			...(parentId ? { parentId } : {}),
		});
	}

	// ---- 3. jobs ----

	/** Run (or hand off) every due queued job; returns how many were started. */
	async runDue(now: DateTime = this.svc.runtime.clock()): Promise<number> {
		const st = this.svc.state;
		let started = 0;
		for (const job of st.listJobs("queued")) {
			if (this.closed) break;
			const nb = st.kvGet(notBeforeKey(job.id));
			if (nb !== null && nb > isoUtc(now)) continue;
			if (this.jobs[job.kind] !== undefined) {
				if (this.vaultBlocks() && this.needsSecrets(job)) {
					this.waitForVault();
					continue;
				}
				await this.serialized(() => this.execute(job.id, false));
				started++;
			} else if (UNATTENDED_KINDS.has(job.kind)) {
				if (this.handed.has(job.id)) continue;
				this.handed.add(job.id);
				const r = this.runner();
				if (r === undefined) {
					const a = st.beginJobRun(job.id);
					st.endJobRun(a.id, { outcome: "failed", error: "运行器未启用" });
					this.log({ job: job.id, kind: job.kind, error: "运行器未启用" });
					continue;
				}
				try {
					await r.startJob(job);
				} catch (e) {
					this.log({ job: job.id, kind: job.kind, error: String(e) });
				}
				started++;
			}
			// Other kinds belong to other modules (e.g. G's workflow steps).
		}
		return started;
	}

	private waitForVault(): void {
		if (this.waitingVault || this.svc.vault === undefined) return;
		this.waitingVault = true;
		this.log({ note: "Vault 已锁定，需要密钥的同步任务等解锁后再跑" });
		void this.svc.vault.whenUnlocked().then(() => {
			this.waitingVault = false;
			if (!this.closed) void this.step();
		});
	}

	private serialized<T>(fn: () => Promise<T>): Promise<T> {
		const p = this.serial.then(fn, fn);
		this.serial = p.catch(() => undefined);
		return p;
	}

	/** Run one queued in-process job now; manual runs never retry. */
	private async execute(jobId: string, manual: boolean): Promise<JobResult> {
		const st = this.svc.state;
		const job = st.getJob(jobId);
		if (job?.status !== "queued")
			return { status: "failed", detail: `job ${jobId} 不在队列里` };
		const handler = this.jobs[job.kind] as InProcessJob;
		const attempt = st.beginJobRun(job.id);
		let r: JobResult;
		try {
			r = await handler(this.svc, job, this.env());
		} catch (e) {
			r =
				e instanceof VaultLocked
					? {
							status: "retry_at",
							at: isoUtc(this.svc.runtime.clock().plus({ minutes: 1 })),
							detail: e.message,
						}
					: {
							status: "failed",
							detail: e instanceof Error ? e.message : String(e),
						};
		}
		const nbKey = notBeforeKey(job.id);
		if (r.status === "succeeded") {
			st.transaction(() => {
				st.endJobRun(attempt.id, { outcome: "succeeded" });
				st.kvDelete(nbKey);
				this.afterSuccess(job, r);
			});
		} else if (r.status === "retry_at" && !manual) {
			st.transaction(() => {
				const next = st.endJobRun(attempt.id, {
					outcome: "retry",
					...(r.detail ? { error: r.detail.slice(0, 1000) } : {}),
				});
				if (next === "queued")
					st.kvSet(nbKey, r.at ?? isoUtc(this.svc.runtime.clock()));
				else {
					st.kvDelete(nbKey);
					this.afterFailure(job, r);
				}
			});
		} else {
			st.transaction(() => {
				st.endJobRun(attempt.id, {
					outcome: "failed",
					...(r.detail ? { error: r.detail.slice(0, 1000) } : {}),
				});
				st.kvDelete(nbKey);
				if (!manual) this.afterFailure(job, r);
			});
		}
		this.log({
			job: job.id,
			kind: job.kind,
			status: r.status,
			...(r.detail ? { detail: r.detail.slice(0, 500) } : {}),
		});
		return r;
	}

	private afterSuccess(job: Job, r: JobResult): void {
		if (isChain(job.payload)) {
			this.enqueueChainStep(
				{ ...job.payload, step: job.payload.step + 1 },
				job.id,
			);
			return;
		}
		// New rows outside the daily chain: evaluate rules now (docs: 序列一更新就求值).
		const out = r.output as { added?: number } | undefined;
		if (job.kind === "sync.series" && (out?.added ?? 0) > 0)
			this.svc.state.enqueueJob({
				kind: "rules.eval",
				key: `rules.eval/after/${job.id}`,
				payload: {},
				maxAttempts: 1,
				parentId: job.id,
			});
	}

	private afterFailure(job: Job, r: JobResult): void {
		if (!isChain(job.payload)) return;
		const p = job.payload;
		const why =
			job.kind === "sync.mock" && r.status === "retry_at"
				? `收盘价一直没有到（已重试 ${JOB_MAX_ATTEMPTS["sync.mock"] ?? 1} 次），今天没有同步持仓，对账和规则提醒也没跑。`
				: `${job.kind} 失败：${(r.detail ?? "").slice(0, 300)}。后面的步骤没跑。`;
		this.env().push.enqueue(
			{
				kind: "system",
				title: "每日任务链停下了",
				body: `${p.fire} 的每日任务链在 ${job.kind} 停下。${why}`,
			},
			`chain:${p.base}:stopped`,
		);
	}

	// ---- jobs.run ----

	/**
	 * Enqueue a job of `kind` and wait for it (plan 6 E1 `jobs.run`, at most 10
	 * minutes). In-process kinds run at once (after any running job), are tried
	 * once, and return their result; unattended kinds go to the runner.
	 */
	async runNow(
		kind: string,
		args: unknown,
		o: { timeoutMs?: number } = {},
	): Promise<JobResult & { job_id: string }> {
		const st = this.svc.state;
		const inProcess = this.jobs[kind] !== undefined;
		if (!inProcess && !UNATTENDED_KINDS.has(kind))
			throw new Error(`未知的任务类型 ${kind}`);
		if (!inProcess && !this.runnerAvailable())
			throw new Error("运行器未启用，不能运行无人值守任务");
		const job = st.enqueueJob({
			kind,
			key: `manual:${kind}:${randomUUID()}`,
			payload: { trigger: "manual", args: args ?? {} },
			maxAttempts: 1,
		});
		if (inProcess) {
			const r = await this.serialized(() => this.execute(job.id, true));
			return { ...r, job_id: job.id };
		}
		await this.runDue();
		const deadline = Date.now() + (o.timeoutMs ?? JOBS_RUN_TIMEOUT_MS);
		for (;;) {
			const j = st.getJob(job.id);
			if (
				j &&
				(j.status === "succeeded" ||
					j.status === "failed" ||
					j.status === "cancelled")
			)
				return {
					status: j.status === "succeeded" ? "succeeded" : "failed",
					job_id: job.id,
					...(j.status === "succeeded"
						? {}
						: { detail: st.listAttempts(job.id).at(-1)?.error ?? j.status }),
				};
			if (Date.now() > deadline)
				return {
					status: "failed",
					job_id: job.id,
					detail: "等待超时，任务仍在运行",
				};
			await new Promise((r) => setTimeout(r, 500));
		}
	}

	// ---- lifecycle ----

	/**
	 * One full pass: timers, inbox, jobs, then the workflows' expiry check
	 * (a question unanswered for WORKFLOW_INPUT_EXPIRY_HOURS stops its run).
	 */
	step(now?: DateTime): Promise<void> {
		this.stepping ??= (async () => {
			try {
				this.tick(now);
				await this.processInbox();
				await this.runDue(now);
			} catch (e) {
				this.log({ error: e instanceof Error ? e.message : String(e) });
			}
			try {
				this.svc.workflows?.expireWaiting();
			} catch (e) {
				this.log({ error: e instanceof Error ? e.message : String(e) });
			} finally {
				this.stepping = undefined;
			}
		})();
		return this.stepping;
	}

	start(): void {
		void this.step();
		this.timer = setInterval(() => {
			void this.step();
		}, this.o.tickMs ?? SCHEDULER_TICK_MS);
		this.timer.unref();
	}

	async close(): Promise<void> {
		this.closed = true;
		this.unsubscribe?.();
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		await this.stepping;
		await this.serial;
	}

	/** The not-before instant of a queued job, if it waits for a retry. */
	notBefore(jobId: string): UtcString | null {
		return this.svc.state.kvGet(notBeforeKey(jobId));
	}
}
