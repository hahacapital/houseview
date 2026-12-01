import type { EventStore } from "../store/events.js";
import type { Ledger } from "../store/ledger.js";
import type { SeriesStore } from "../store/series.js";
import type { Clock } from "../time.js";

export interface ToolContext {
	ledger: Ledger;
	series: SeriesStore;
	events: EventStore;
	clock: Clock;
}

/** Thrown by tools for bad arguments; callTool maps it to invalid_args. */
export class ToolArgError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ToolArgError";
	}
}
