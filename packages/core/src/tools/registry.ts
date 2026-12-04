import {
	findToolSpec,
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
import { BACKTEST_HANDLERS } from "./backtest.js";
import { CONFIG_HANDLERS } from "./config.js";
import { CONNECTORS_HANDLERS } from "./connectors.js";
import {
	type HandlerTable,
	TokenEnded,
	ToolArgError,
	type ToolCaller,
	type ToolContext,
	ToolFailed,
} from "./context.js";
import { READ_HANDLERS } from "./read.js";
import { RECORDS_HANDLERS } from "./records.js";
import { RefNotFound } from "./refs.js";
import { RUNS_HANDLERS } from "./runs.js";
import { VAULT_HANDLERS } from "./vault.js";

export type ToolErrorCode =
	| "unknown_tool"
	| "unauthorized"
	| "forbidden"
	| "invalid_args"
	| "failed";

const RPC_CODES: Record<ToolErrorCode, number> = {
	unknown_tool: RPC_ERR.method,
	unauthorized: RPC_ERR.unauthorized,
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

/** Tools offered to a caller: placeholders never, main-only tools only to the main agent. */
export function listTools(
	scopes: Scope[] | "all",
	specs: readonly ToolSpec[] = TOOL_SPECS,
): ToolSpec[] {
	return specs.filter(
		(t) => scopes === "all" || (scopes.includes(t.scope) && !t.mainOnly),
	);
}

function issuesMessage(e: ZodError): string {
	return e.issues
		.slice(0, 5)
		.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
		.join("; ");
}

/**
 * Every group's handlers, one line per group (mirrors protocol/src/tools/index.ts).
 * Exported so tests can check every registered spec has one.
 */
export const HANDLERS: HandlerTable = {
	...READ_HANDLERS,
	...BACKTEST_HANDLERS,
	...CONFIG_HANDLERS,
	...VAULT_HANDLERS,
	...CONNECTORS_HANDLERS,
	...RUNS_HANDLERS,
	...RECORDS_HANDLERS,
};

const MAX_ENGINE_MESSAGE = 500;

export async function callTool(
	ctx: ToolContext,
	name: string,
	rawArgs: unknown,
	scopes: Scope[] | "all",
	caller: Omit<ToolCaller, "scopes"> = {},
): Promise<unknown> {
	const spec = ctx.toolSpecs
		? ctx.toolSpecs.find((t) => t.name === name)
		: findToolSpec(name);
	const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
	if (spec === undefined || handler === undefined)
		throw new ToolError("unknown_tool", `未知工具 ${name.slice(0, 100)}`);
	// mainOnly is checked on its own as well: a token whose stored scopes were
	// tampered to include a main-only group still gets nothing.
	if (scopes !== "all" && (spec.mainOnly || !scopes.includes(spec.scope)))
		throw new ToolError("forbidden", forbiddenMessage(name));
	const who: ToolCaller = { ...caller, scopes };
	const parsed = spec.input.safeParse(rawArgs ?? {});
	if (!parsed.success)
		throw new ToolError("invalid_args", issuesMessage(parsed.error));
	try {
		return await handler(ctx, parsed.data, who);
	} catch (e) {
		if (e instanceof ToolError) throw e;
		if (e instanceof ToolArgError)
			throw new ToolError("invalid_args", e.message);
		if (e instanceof ToolFailed) throw new ToolError("failed", e.message);
		if (e instanceof TokenEnded) throw new ToolError("unauthorized", e.message);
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
