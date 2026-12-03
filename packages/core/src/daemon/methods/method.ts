import type { Scope } from "@houseview/protocol";
import type { z } from "zod";
import type { TokenInfo } from "../../state/store.js";
import type { DaemonServices } from "../services.js";

/** Thrown by handlers: its code and message go back to the caller as they are. */
export { RpcError } from "../client.js";

/** Who sent a request, as server.ts established it before calling the handler. */
export interface Caller {
	/** "all" for the token-less main agent, else the verified token's scopes. */
	scopes: Scope[] | "all";
	/** The verified token, when one was sent. */
	token?: TokenInfo;
	/** MCP clientInfo.name forwarded by the shim. */
	client?: string;
}

export interface MethodReply {
	result: unknown;
	/** Runs after the reply has been written (e.g. daemon.stop closes the daemon). */
	after?: () => void;
}

export interface RpcMethod {
	name: string;
	params: z.ZodType;
	/** Refused (-32002) when the request carries any token. */
	mainOnly: boolean;
	handler(
		svc: DaemonServices,
		params: unknown,
		caller: Caller,
	): MethodReply | Promise<MethodReply>;
}

/** Typed helper: `params` is parsed with the schema before the handler sees it. */
export function defineMethod<S extends z.ZodType>(m: {
	name: string;
	params: S;
	mainOnly: boolean;
	handler(
		svc: DaemonServices,
		params: z.output<S>,
		caller: Caller,
	): MethodReply | Promise<MethodReply>;
}): RpcMethod {
	return m as RpcMethod;
}
