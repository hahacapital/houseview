import type { Scope, ToolSpec, UtcString } from "@houseview/protocol";
import type { DaemonServices } from "../daemon/services.js";
import type { DataEngine } from "../dataengine/supervisor.js";
import type { TokenInfo } from "../state/store.js";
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
	/**
	 * The daemon's service container (config, vault, push, ...), set by
	 * startDaemon. Absent when tools run outside the daemon (CLI, tests).
	 */
	services?: DaemonServices;
	/**
	 * @internal Test seam (plan 6 J1): the tool table the registry offers and
	 * enforces, in place of protocol's TOOL_SPECS. Never set in production.
	 */
	toolSpecs?: readonly ToolSpec[];
}

/** Who is calling a tool. */
export interface ToolCaller {
	/** "all" is the token-less main agent. */
	scopes: Scope[] | "all";
	/** MCP clientInfo.name forwarded by the shim, e.g. "codex-mcp-client". */
	client?: string;
	/** The verified token, when the call carried one. */
	token?: TokenInfo;
}

/** A tool implementation; `a` has already been parsed by the tool's zod input. */
export type ToolHandler = (
	ctx: ToolContext,
	// biome-ignore lint/suspicious/noExplicitAny: args are validated by the spec's zod schema
	a: any,
	caller: ToolCaller,
) => unknown;

/** One group's handlers by tool name; registry.ts merges the groups. */
export type HandlerTable = Record<string, ToolHandler>;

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

/**
 * Thrown by write tools when the caller's token (or the attempt it belongs
 * to) ended after the request was authenticated; callTool maps it to
 * unauthorized (-32001), the same answer an already-dead token gets.
 */
export class TokenEnded extends Error {
	constructor() {
		super("token 无效、过期或已作废");
		this.name = "TokenEnded";
	}
}
