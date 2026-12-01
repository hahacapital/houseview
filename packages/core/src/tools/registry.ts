import {
	forbiddenMessage,
	RPC_ERR,
	type Scope,
	TOOL_SPECS,
	type ToolSpec,
} from "@houseview/protocol";
import { ZodError } from "zod";
import {
	DataEngineError,
	DataEngineUnavailable,
} from "../dataengine/supervisor.js";
import { backtestRun, backtestSweep } from "./backtest.js";
import { ToolArgError, type ToolContext, ToolFailed } from "./context.js";
import { calendarQuery, newsQuery, seriesQuery, seriesSearch } from "./data.js";
import {
	portfolioChanges,
	portfolioGet,
	reconcileStatus,
	transactionsQuery,
} from "./portfolio.js";
import { RefNotFound } from "./refs.js";

export type ToolErrorCode =
	| "unknown_tool"
	| "forbidden"
	| "invalid_args"
	| "failed";

const RPC_CODES: Record<ToolErrorCode, number> = {
	unknown_tool: RPC_ERR.method,
	forbidden: RPC_ERR.forbidden,
	invalid_args: RPC_ERR.params,
	failed: RPC_ERR.toolFailed,
};

export class ToolError extends Error {
	readonly rpcCode: number;
	constructor(
		readonly code: ToolErrorCode,
		message: string,
	) {
		super(message);
		this.name = "ToolError";
		this.rpcCode = RPC_CODES[code];
	}
}

export function listTools(scopes: Scope[] | "all"): ToolSpec[] {
	return TOOL_SPECS.filter((t) => scopes === "all" || scopes.includes(t.scope));
}

function issuesMessage(e: ZodError): string {
	return e.issues
		.slice(0, 5)
		.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
		.join("; ");
}

// biome-ignore lint/suspicious/noExplicitAny: args are validated by the spec's zod schema
type Handler = (ctx: ToolContext, a: any) => unknown;
const HANDLERS: Record<string, Handler> = {
	portfolio_get: portfolioGet,
	portfolio_changes: portfolioChanges,
	transactions_query: transactionsQuery,
	reconcile_status: reconcileStatus,
	series_search: seriesSearch,
	series_query: seriesQuery,
	news_query: newsQuery,
	calendar_query: calendarQuery,
	backtest_run: backtestRun,
	backtest_sweep: backtestSweep,
};

const MAX_ENGINE_MESSAGE = 500;

export async function callTool(
	ctx: ToolContext,
	name: string,
	rawArgs: unknown,
	scopes: Scope[] | "all",
): Promise<unknown> {
	const spec = TOOL_SPECS.find((t) => t.name === name);
	const handler = HANDLERS[name];
	if (spec === undefined || handler === undefined)
		throw new ToolError("unknown_tool", `未知工具 ${name.slice(0, 100)}`);
	if (scopes !== "all" && !scopes.includes(spec.scope))
		throw new ToolError("forbidden", forbiddenMessage(name));
	const parsed = spec.input.safeParse(rawArgs ?? {});
	if (!parsed.success)
		throw new ToolError("invalid_args", issuesMessage(parsed.error));
	try {
		return await handler(ctx, parsed.data);
	} catch (e) {
		if (e instanceof ToolError) throw e;
		if (e instanceof ToolArgError)
			throw new ToolError("invalid_args", e.message);
		if (e instanceof ToolFailed) throw new ToolError("failed", e.message);
		if (e instanceof DataEngineUnavailable)
			throw new ToolError("failed", `DataEngine 不可用：${e.reason}`);
		if (e instanceof DataEngineError) {
			// -32602 messages are the engine's own rule errors, written to be shown.
			if (e.code === RPC_ERR.params)
				throw new ToolError(
					"invalid_args",
					e.message.slice(0, MAX_ENGINE_MESSAGE),
				);
			throw new ToolError("failed", "DataEngine 执行失败");
		}
		if (e instanceof ZodError)
			throw new ToolError(
				"invalid_args",
				e.issues
					.slice(0, 5)
					.map((i) => i.path.join(".") || "(root)")
					.join(", "),
			);
		if (e instanceof RefNotFound) throw new ToolError("failed", e.message);
		const kind = e instanceof Error ? e.name : "unknown";
		throw new ToolError("failed", `工具 ${name} 执行失败 (${kind})`);
	}
}
