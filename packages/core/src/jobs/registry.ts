import type { UtcString } from "@houseview/protocol";
import type { DateTime } from "luxon";
import type { DaemonServices } from "../daemon/services.js";
import { AGENT_CONNECTOR_JOB, agentConnectorJob } from "../sandbox/agent.js";
import { eventScanJob } from "../scheduler/events.js";
import type { PushSink } from "../scheduler/push.js";
import { reconcilePushJob } from "../scheduler/reconcile.js";
import { rulesEvalJob } from "../scheduler/rules.js";
import type { Job } from "../state/store.js";
import { isoUtc, parseUtc } from "../time.js";
import { housekeeping } from "./housekeeping.js";
import {
	ClosesNotYetAvailable,
	NoMockScenario,
	type SyncDeps,
	syncEvents,
	syncMock,
	syncSeries,
	writeInstantStamp,
} from "./sync.js";

/** How an in-process job ended (plan 6 E1). */
export interface JobResult {
	status: "succeeded" | "failed" | "retry_at";
	/** When to try again (retry_at). */
	at?: UtcString;
	/** One line for logs and pushes. */
	detail?: string;
	/** What `houseview <command>` prints when it ran through the daemon. */
	output?: unknown;
}

/** What the scheduler hands each in-process job besides the services. */
export interface JobEnv {
	sync: SyncDeps;
	push: PushSink;
	/** Appends to logs/scheduler.jsonl. */
	log(event: Record<string, unknown>): void;
	/** Test seams for the event scan. */
	intraday?: IntradayFetch;
}

export interface IntradayQuote {
	symbol: string;
	price: number;
	/** Time of the latest bar. */
	at: UtcString;
}
export type IntradayFetch = (symbol: string) => Promise<IntradayQuote>;

export type InProcessJob = (
	svc: DaemonServices,
	job: Job,
	env: JobEnv,
) => Promise<JobResult>;

/** The closes are not in yet: retry this much later, this many times (〔我定〕16). */
export const CLOSES_RETRY_MIN = 30;
export const CLOSES_RETRIES = 6;

type Args = Record<string, unknown>;
const args = (job: Job): Args =>
	job.payload !== null && typeof job.payload === "object"
		? (((job.payload as { args?: unknown }).args ?? {}) as Args)
		: {};
const str = (v: unknown): string | undefined =>
	typeof v === "string" ? v : undefined;
const strs = (v: unknown): string[] | undefined =>
	Array.isArray(v) && v.every((x) => typeof x === "string")
		? (v as string[])
		: undefined;

function sources(svc: DaemonServices) {
	return svc.config?.config().sources;
}

const added = (rs: { added?: number }[]) =>
	rs.reduce((n, r) => n + (r.added ?? 0), 0);
const failures = (rs: { connector: string; error?: string }[]) =>
	rs.filter((r) => r.error !== undefined);

function summary(rs: { connector: string; added?: number; error?: string }[]) {
	const bad = failures(rs);
	return bad.length === 0
		? `新增 ${added(rs)} 行`
		: `新增 ${added(rs)} 行；${bad.length} 个来源失败：${bad
				.map((r) => `${r.connector}（${r.error}）`)
				.join("；")
				.slice(0, 500)}`;
}

/**
 * Jobs the daemon runs in its own process, by job kind. A part adds its kind
 * here (plan 6 E1); unattended runs (brief, workflow, event_wake) go to the
 * runner instead.
 */
export const IN_PROCESS_JOBS: Record<string, InProcessJob> = {
	/** series fetch; partial failures are recorded, never fatal. */
	"sync.series": async (svc, job, env) => {
		const a = args(job);
		const src = sources(svc);
		const symbols = strs(a.symbols) ?? src?.extra_symbols;
		const fred = strs(a.fred) ?? src?.fred;
		const rs = await syncSeries(env.sync, {
			...(str(a.since) ? { since: str(a.since) } : {}),
			...(str(a.until) ? { until: str(a.until) } : {}),
			...(symbols ? { symbols } : {}),
			...(fred ? { fred } : {}),
		});
		return {
			status: "succeeded",
			detail: summary(rs),
			output: { results: rs, added: added(rs) },
		};
	},
	/** news and/or calendar fetch; partial failures are recorded, never fatal. */
	"sync.events": async (_svc, job, env) => {
		const a = args(job);
		const kind =
			a.kind === "news" || a.kind === "calendar" ? a.kind : undefined;
		const rs = await syncEvents(env.sync, {
			...(kind ? { kind } : {}),
			...(str(a.since) ? { since: str(a.since) } : {}),
			...(str(a.until) ? { until: str(a.until) } : {}),
		});
		return {
			status: "succeeded",
			detail: summary(rs),
			output: { results: rs, added: added(rs) },
		};
	},
	/**
	 * mock sync and reconcile. `args.at` simulates now (and stamps the version,
	 * as the CLI does); otherwise the version is stamped when it is written.
	 */
	"sync.mock": async (_svc, job, env) => {
		const at = str(args(job).at);
		const now: DateTime = at ? parseUtc(at) : env.sync.clock();
		try {
			const r = await syncMock(
				env.sync,
				now,
				at ? {} : { stamp: writeInstantStamp(env.sync.ledger, env.sync.clock) },
			);
			return {
				status: "succeeded",
				detail: `持仓 ${r.sync.stateDate}，新成交 ${r.sync.newTransactions} 笔`,
				output: r,
			};
		} catch (e) {
			if (e instanceof NoMockScenario)
				// Nothing to sync yet; the rest of the daily chain still runs.
				return { status: "succeeded", detail: "没有模拟券商剧本，跳过" };
			if (e instanceof ClosesNotYetAvailable)
				return {
					status: "retry_at",
					at: isoUtc(env.sync.clock().plus({ minutes: CLOSES_RETRY_MIN })),
					detail: e.message,
				};
			throw e;
		}
	},
	"reconcile.push": reconcilePushJob,
	"rules.eval": rulesEvalJob,
	event_scan: eventScanJob,
	/** Weekly cleanup (plan 6 L1); logged, never pushed, never retried. */
	housekeeping: async (svc) => {
		housekeeping({
			home: svc.runtime.home,
			state: svc.state,
			clock: svc.runtime.clock,
		});
		return { status: "succeeded" };
	},
	/** Agent-written connector run (plan 6 I2); handles a locked vault itself. */
	[AGENT_CONNECTOR_JOB]: async (svc, job) =>
		(await agentConnectorJob(svc, job)) as JobResult,
};

/** Kinds whose handler reads vault secrets: not started while the vault is locked. */
export const JOBS_NEEDING_SECRETS: ReadonlySet<string> = new Set([
	"sync.series",
	"sync.events",
	"event_scan",
]);

/**
 * Attempts of a scheduled in-process job. A handler's "failed" ends the job at
 * once; the second attempt is for a daemon that died mid-job (recover() marks
 * that attempt stale and the job runs again). Manual `jobs.run` runs: one.
 */
export const DEFAULT_MAX_ATTEMPTS = 2;

/** Attempts per kind when scheduled, where DEFAULT_MAX_ATTEMPTS is not right. */
export const JOB_MAX_ATTEMPTS: Record<string, number> = {
	"sync.mock": 1 + CLOSES_RETRIES,
};
