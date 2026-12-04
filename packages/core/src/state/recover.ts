import {
	DEFAULT_ORPHAN_OPS,
	type OrphanOps,
	stopOrphan,
} from "../runner/orphans.js";
import type { StateStore } from "./store.js";

export interface RecoverReport {
	staleAttempts: string[];
	/** Attempts whose harness process group was killed (plan 6 〔我定〕10). */
	killedAttempts?: string[];
	requeuedJobs: string[];
	failedJobs: string[];
	resetOutbox: number;
	resetInbox: number;
}

/**
 * kv prefix of a job a restart failed (its last attempt went stale, no
 * attempts left), value = that attempt's id. Written in the recovery
 * transaction, removed by whoever reports the job (the runner, for
 * unattended runs), so the report survives a crash right after recovery.
 */
export const RECOVERED_FAILED = "recover:failed:";

/** Outbox kinds whose interrupted rows are resent marked as possible duplicates. */
export const UNCERTAIN_ON_RESTART = ["push"];

/**
 * Restart recovery: run once at daemon start, in a single transaction. Every
 * attempt still `running` belongs to an earlier daemon and becomes `stale`
 * (its job retried while attempts remain); a harness process it left behind
 * is killed when its pid and start time both match (runner/orphans.ts).
 */
export function recover(
	store: StateStore,
	isAlive: (pid: number) => boolean,
	orphans: OrphanOps = DEFAULT_ORPHAN_OPS,
): RecoverReport {
	return store.transaction(() => {
		const rep: RecoverReport = {
			staleAttempts: [],
			requeuedJobs: [],
			failedJobs: [],
			resetOutbox: 0,
			resetInbox: 0,
		};
		for (const a of store.listRunningAttempts()) {
			if (stopOrphan(a, isAlive, orphans)) {
				rep.killedAttempts ??= [];
				rep.killedAttempts.push(a.id);
			}
			const next = store.settleAttempt(a.id, "stale");
			rep.staleAttempts.push(a.id);
			if (next === "queued") rep.requeuedJobs.push(a.jobId);
			else if (next === "failed") {
				rep.failedJobs.push(a.jobId);
				store.kvSet(`${RECOVERED_FAILED}${a.jobId}`, a.id);
			}
		}
		// A push cut off mid-send may have gone out: resend it marked (〔我定〕7).
		rep.resetOutbox = store.outboxResetSending(UNCERTAIN_ON_RESTART);
		rep.resetInbox = store.inboxResetProcessing();
		return rep;
	});
}
