import type { UtcString } from "@houseview/protocol";
import type { DataEngine } from "../dataengine/supervisor.js";
import type { EventStore } from "../store/events.js";
import type { Ledger } from "../store/ledger.js";
import type { SeriesStore } from "../store/series.js";
import { type Clock, isoUtc } from "../time.js";

export interface ToolContext {
	ledger: Ledger;
	series: SeriesStore;
	events: EventStore;
	clock: Clock;
	/** Backtest engine; the subprocess starts on first call. */
	dataengine: DataEngine;
	/** HOUSEVIEW_HOME: backtest run records live under <home>/runs/backtests. */
	home: string;
}

/**
 * The instant a tool answers for: the requested as_of, but never later than
 * now, so a ref can never name a future instant whose answer would change.
 */
export function clampAsOf(ctx: ToolContext, requested?: UtcString): UtcString {
	const now = isoUtc(ctx.clock());
	return requested === undefined || requested > now ? now : requested;
}

/** Thrown by tools for bad arguments; callTool maps it to invalid_args. */
export class ToolArgError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolArgError";
	}
}

/** Thrown by tools for a failure whose message is safe to show; callTool maps it to failed. */
export class ToolFailed extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolFailed";
	}
}
