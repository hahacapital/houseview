import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type RunMeta, zRunMeta } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { StateStore } from "../state/store.js";

export const runDir = (home: string, jobId: string) =>
	join(home, "runs", jobId);
export const workDir = (home: string, jobId: string, n: number) =>
	join(runDir(home, jobId), `work-${n}`);
export const outputFile = (n: number) => `output-${n}.json`;

/** Writes `path` via a temp file and rename, so readers never see half a file. */
export function writeAtomic(path: string, text: string, mode = 0o600): void {
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, text, { mode });
	renameSync(tmp, path);
}

/** The trigger a job's payload names ("schedule", "manual", "event"), else "unknown". */
export function jobTrigger(payload: unknown): string {
	const t = (payload as { trigger?: unknown } | null)?.trigger;
	return typeof t === "string" ? t : "unknown";
}

/** cost_usd above the budget_usd of the spec the attempt was spawned with. */
function overBudget(
	state: StateStore,
	attemptId: string,
	cost: string | null,
): boolean {
	if (cost === null) return false;
	const budget = (
		state.outboxByIdem(`spawn:${attemptId}`)?.payload as
			| { spec?: { budget_usd?: unknown } }
			| undefined
	)?.spec?.budget_usd;
	return typeof budget === "number" && new Decimal(cost).greaterThan(budget);
}

/** The `provenance` of runs/<job>/meta.json as it stands, if any. */
function currentProvenance(dir: string): RunMeta["provenance"] {
	try {
		const m = zRunMeta.safeParse(
			JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")),
		);
		return m.success ? m.data.provenance : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Sets the provenance check's record (plan 6 H2) in runs/<job>/meta.json,
 * rewriting it atomically. No meta.json yet: nothing is written.
 */
export function setRunProvenance(
	home: string,
	jobId: string,
	provenance: NonNullable<RunMeta["provenance"]>,
): void {
	const path = join(runDir(home, jobId), "meta.json");
	let meta: RunMeta;
	try {
		meta = zRunMeta.parse(JSON.parse(readFileSync(path, "utf8")));
	} catch {
		return;
	}
	writeAtomic(
		path,
		`${JSON.stringify(zRunMeta.parse({ ...meta, provenance }), null, 2)}\n`,
	);
}

/**
 * Rebuilds runs/<job>/meta.json from the state database (zRunMeta) and
 * writes it atomically, keeping the provenance record already there;
 * returns what was written.
 */
export function writeRunMeta(
	home: string,
	state: StateStore,
	jobId: string,
	run: {
		harness: RunMeta["harness"];
		model: string | null;
		skills: RunMeta["skills"];
	},
): RunMeta {
	const job = state.getJob(jobId);
	if (job === null) throw new Error(`no job ${jobId}`);
	const dir = runDir(home, jobId);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const attempts = state.listAttempts(jobId);
	const meta: RunMeta = zRunMeta.parse({
		job_id: job.id,
		kind: job.kind,
		trigger: jobTrigger(job.payload),
		harness: run.harness,
		model: attempts.findLast((a) => a.model)?.model ?? run.model,
		skills: run.skills,
		attempts: attempts.map((a) => ({
			n: a.n,
			status: a.status,
			session_id: a.sessionId,
			started_at: a.startedAt,
			ended_at: a.endedAt,
			tokens_in: a.tokensIn,
			tokens_out: a.tokensOut,
			cost_usd: a.costUsd,
			estimated: a.costEstimated ?? true,
			error: a.error,
			...(overBudget(state, a.id, a.costUsd) && { over_budget: true }),
			output: existsSync(join(dir, outputFile(a.n))) ? outputFile(a.n) : null,
		})),
		status: job.status,
		provenance: currentProvenance(dir),
	});
	writeAtomic(join(dir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`);
	return meta;
}
