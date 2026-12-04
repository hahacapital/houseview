import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Ref } from "@houseview/protocol";
import type { DaemonServices } from "../daemon/services.js";
import type { PushMessage } from "../push/channel.js";
import { isoUtc } from "../time.js";

/**
 * A number (or news title) shown in a deterministic push, with the ref it
 * came from, or the formula over refs that computes it (`a`, `b`, ... name
 * the inputs in order).
 */
export type NumRef =
	| { value: string | number; ref: Ref }
	| { value: number; formula: string; inputs: Ref[] };

/**
 * A push written by code (rule alerts, reconcile differences, event alerts):
 * every number in title or body is listed in `refs` (plan 6 global
 * constraints: pushed numbers pass provenance too). Extra fields ride along
 * in the outbox payload; channels ignore them.
 */
export interface AlertMessage extends PushMessage {
	refs: NumRef[];
}

export type EnqueueResult =
	| "queued"
	| "duplicate"
	| "capped"
	| "quiet"
	/** No push service in this daemon: written to logs/push-unsent.jsonl. */
	| "unsent";

export interface EnqueueOptions {
	jobId?: string;
	/** Event and rule alerts count toward limits.daily_pushes (D2's default for them). */
	countsTowardCap?: boolean;
}

/**
 * What part E needs from part D2's PushService (plan 6 D2):
 * enqueue(message, key, o) with the outbox idempotency key
 * `push:<key>:<sha256(channel + title + body)[:16]>` computed by D2.
 * `key` here is the job or event key, e.g. `rule:ma120:2026-12-03:true`.
 */
export interface PushEnqueuer {
	enqueue(
		m: PushMessage,
		key: string,
		o?: EnqueueOptions,
	): Exclude<EnqueueResult, "unsent">;
}

export interface PushSink {
	enqueue(m: PushMessage, key: string, o?: EnqueueOptions): EnqueueResult;
}

function appendLine(path: string, v: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	appendFileSync(path, `${JSON.stringify(v)}\n`, { mode: 0o600 });
}

/**
 * Pushes through svc.push when D2's service is there; otherwise the message is
 * only logged. Messages carrying refs are also appended to
 * runs/alerts/<yyyy-mm>.jsonl, the record a ref in a push points back to
 * (housekeeping keeps the backtest records such a line cites).
 */
export function pushSink(svc: DaemonServices): PushSink {
	const home = svc.runtime.home;
	const clock = svc.runtime.clock;
	return {
		enqueue(m, key, o) {
			const p = svc.push as Partial<PushEnqueuer> | undefined;
			const at = isoUtc(clock());
			const result: EnqueueResult =
				typeof p?.enqueue === "function" ? p.enqueue(m, key, o) : "unsent";
			if ("refs" in m || result === "unsent") {
				const line = { at, key, result, message: m };
				if ("refs" in m)
					appendLine(
						join(home, "runs", "alerts", `${at.slice(0, 7)}.jsonl`),
						line,
					);
				if (result === "unsent")
					appendLine(join(home, "logs", "push-unsent.jsonl"), line);
			}
			return result;
		},
	};
}

/** Plain decimal text for a pushed number (at most `digits` decimals, no exponent). */
export function fmtNum(v: number, digits = 2): string {
	const s = v.toFixed(digits);
	return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}
