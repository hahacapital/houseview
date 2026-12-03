import type { UtcString } from "@houseview/protocol";
import { isoUtc } from "../time.js";
import type { OutboxRow } from "./queues.js";
import type { StateStore } from "./store.js";

const MAX_TRIES = 8;
const ROW_TIMEOUT_MS = 60_000;
const defaultBackoff = (tries: number) => Math.min(60 * 2 ** (tries - 1), 3600);

/** Sends one row; `signal` aborts when the row times out or the dispatcher stops. */
export type OutboxHandler = (
	row: OutboxRow,
	signal: AbortSignal,
) => Promise<void>;

class Stopped extends Error {}

/**
 * Thrown by a handler to retry at a set time instead of the default backoff.
 * `consumeTry: false` gives the claim's try back (the row was never really
 * tried, e.g. the vault is locked), so waiting never exhausts the row.
 */
export class OutboxRetryAt extends Error {
	readonly consumeTry: boolean;
	constructor(
		readonly at: UtcString,
		message: string,
		o: { consumeTry?: boolean } = {},
	) {
		super(message);
		this.name = "OutboxRetryAt";
		this.consumeTry = o.consumeTry ?? true;
	}
}

/** Thrown by a handler when retrying cannot help: the row fails at once. */
export class OutboxGiveUp extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OutboxGiveUp";
	}
}

export class OutboxDispatcher {
	private readonly batch: number;
	private readonly backoffSec: (tries: number) => number;
	private readonly rowTimeoutMs: number;
	private stopped = false;
	private current: AbortController | undefined;
	private onStop: (() => void) | undefined;

	constructor(
		private readonly store: StateStore,
		private readonly handlers: Record<string, OutboxHandler>,
		o: {
			batch?: number;
			backoffSec?: (tries: number) => number;
			rowTimeoutMs?: number;
		} = {},
	) {
		this.batch = o.batch ?? 20;
		this.backoffSec = o.backoffSec ?? defaultBackoff;
		this.rowTimeoutMs = o.rowTimeoutMs ?? ROW_TIMEOUT_MS;
	}

	/**
	 * Stop at once: a running tick returns without waiting for its handler, and rows it
	 * claimed but did not finish stay 'sending' until recovery resets them at next start.
	 */
	stop(): void {
		this.stopped = true;
		this.current?.abort();
		this.onStop?.();
	}

	/** Process one batch; returns the number of rows claimed. */
	async tick(): Promise<number> {
		if (this.stopped) return 0;
		const rows = this.store.outboxClaim(this.batch, Object.keys(this.handlers));
		for (const row of rows) {
			if (this.stopped) break;
			const handler = this.handlers[row.kind] as OutboxHandler;
			try {
				await this.run(handler, row);
				this.store.outboxDone(row.id);
			} catch (e) {
				if (e instanceof Stopped) break;
				const msg = e instanceof Error ? e.message : String(e);
				if (e instanceof OutboxRetryAt && !e.consumeTry) {
					this.store.outboxRelease(row.id, msg, e.at);
					continue;
				}
				if (e instanceof OutboxGiveUp) {
					this.store.outboxFail(row.id, msg, null);
					continue;
				}
				const retryAt =
					row.tries >= MAX_TRIES
						? null
						: e instanceof OutboxRetryAt
							? e.at
							: isoUtc(
									this.store
										.clockNow()
										.plus({ seconds: this.backoffSec(row.tries) }),
								);
				this.store.outboxFail(row.id, msg, retryAt);
			}
		}
		return rows.length;
	}

	/** The handler, bounded by the row timeout and by stop(). */
	private run(handler: OutboxHandler, row: OutboxRow): Promise<void> {
		const ac = new AbortController();
		this.current = ac;
		let timer: NodeJS.Timeout | undefined;
		return new Promise<void>((resolve, reject) => {
			this.onStop = () => reject(new Stopped());
			timer = setTimeout(() => {
				ac.abort();
				reject(
					new Error(`outbox handler timed out after ${this.rowTimeoutMs} ms`),
				);
			}, this.rowTimeoutMs);
			handler(row, ac.signal).then(resolve, reject);
		}).finally(() => {
			clearTimeout(timer);
			this.current = undefined;
			this.onStop = undefined;
		});
	}
}
