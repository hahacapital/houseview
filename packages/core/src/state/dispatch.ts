import { isoUtc } from "../time.js";
import type { OutboxRow } from "./queues.js";
import type { StateStore } from "./store.js";

const MAX_TRIES = 8;
const defaultBackoff = (tries: number) => Math.min(60 * 2 ** (tries - 1), 3600);

export class OutboxDispatcher {
	private readonly batch: number;
	private readonly backoffSec: (tries: number) => number;

	constructor(
		private readonly store: StateStore,
		private readonly handlers: Record<
			string,
			(row: OutboxRow) => Promise<void>
		>,
		o: { batch?: number; backoffSec?: (tries: number) => number } = {},
	) {
		this.batch = o.batch ?? 20;
		this.backoffSec = o.backoffSec ?? defaultBackoff;
	}

	/** Process one batch; returns the number of rows handled. */
	async tick(): Promise<number> {
		const rows = this.store.outboxClaim(this.batch, Object.keys(this.handlers));
		for (const row of rows) {
			const handler = this.handlers[row.kind] as (
				row: OutboxRow,
			) => Promise<void>;
			try {
				await handler(row);
				this.store.outboxDone(row.id);
			} catch (e) {
				const msg = e instanceof Error ? e.message : String(e);
				const retryAt =
					row.tries >= MAX_TRIES
						? null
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
}
