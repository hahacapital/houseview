import type { StateStore } from "./store.js";

export interface RecoverReport {
	staleAttempts: string[];
	requeuedJobs: string[];
	failedJobs: string[];
	resetOutbox: number;
	resetInbox: number;
}

/** Outbox kinds whose interrupted rows are resent marked as possible duplicates. */
export const UNCERTAIN_ON_RESTART = ["push"];

/** Restart recovery: run once at daemon start, in a single transaction. */
export function recover(
	store: StateStore,
	isAlive: (pid: number) => boolean,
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
			if (a.pid !== null && isAlive(a.pid)) continue;
			const next = store.settleAttempt(a.id, "stale");
			rep.staleAttempts.push(a.id);
			if (next === "queued") rep.requeuedJobs.push(a.jobId);
			else if (next === "failed") rep.failedJobs.push(a.jobId);
		}
		// A push cut off mid-send may have gone out: resend it marked (〔我定〕7).
		rep.resetOutbox = store.outboxResetSending(UNCERTAIN_ON_RESTART);
		rep.resetInbox = store.inboxResetProcessing();
		return rep;
	});
}
