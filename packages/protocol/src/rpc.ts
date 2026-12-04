import { z } from "zod";
import { zHarnessName } from "./runs.js";
import { zScope } from "./scopes.js";
import { zVaultRpcParams } from "./vault.js";

export const zRpcRequest = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number(), z.null()]).optional(),
	method: z.string(),
	params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof zRpcRequest>;

export const RPC_ERR = {
	parse: -32700,
	invalid: -32600,
	method: -32601,
	params: -32602,
	unauthorized: -32001,
	forbidden: -32002,
	toolFailed: -32003,
} as const;

export function forbiddenMessage(toolName: string): string {
	return `工具 ${toolName} 不在凭证范围内`;
}

/** Token lifetime bounds in seconds (inclusive). */
export const TOKEN_TTL_MIN_SEC = 1;
export const TOKEN_TTL_MAX_SEC = 86_400;

/** MCP clientInfo.name as the shim saw it (e.g. "claude-code", "codex-mcp-client"). */
const zClient = z.string().max(100).optional();

export const zRpcParams = {
	"daemon.status": z.object({}),
	"daemon.stop": z.object({}),
	"tools.list": z.object({ token: z.string().optional(), client: zClient }),
	"tools.call": z.object({
		token: z.string().optional(),
		client: zClient,
		name: z.string(),
		arguments: z.record(z.string(), z.unknown()),
	}),
	"ref.resolve": z.object({ ref: z.string() }),
	"token.issue": z.object({
		scopes: z.array(zScope).min(1),
		ttl_sec: z.number().int().min(TOKEN_TTL_MIN_SEC).max(TOKEN_TTL_MAX_SEC),
		parent_token: z.string().optional(),
	}),
	/** Run a daemon job and wait for it (plan 6 E1; the CLI's write commands). */
	"jobs.run": z.object({
		kind: z.string().min(1).max(64),
		args: z.record(z.string(), z.unknown()).optional(),
	}),
	/** The startup security self-check again, now (plan 6 J1). */
	"selfcheck.run": z.object({}),
	/** One real harness run that is asked to call config_apply (spends quota). */
	"selfcheck.live": z.object({
		harness: zHarnessName,
		model: z.string().min(1).max(100).optional(),
	}),
	...zVaultRpcParams,
} as const;
