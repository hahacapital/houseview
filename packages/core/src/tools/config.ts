import type { ConfigChange, ConfigFileName } from "@houseview/protocol";
import type { ConfigService } from "../config/service.js";
import { type HandlerTable, type ToolContext, ToolFailed } from "./context.js";

function service(ctx: ToolContext): ConfigService {
	const s = ctx.services?.config;
	if (s === undefined)
		throw new ToolFailed(
			"配置服务没有启用：配置工具只在 Houseview daemon 里可用",
		);
	return s;
}

/** Handlers for protocol/src/tools/config.ts (plan 6 part B). */
export const CONFIG_HANDLERS: HandlerTable = {
	config_propose: (ctx, a: { change: ConfigChange }, caller) =>
		service(ctx).propose(a.change, caller),
	config_apply: (ctx, a: { proposal_id: string }, caller) =>
		service(ctx).apply(a.proposal_id, caller),
	config_undo: (ctx, a: { change_id?: string }, caller) =>
		service(ctx).undo(a.change_id, caller),
	config_history: (ctx, a: { limit: number; file?: string }) =>
		service(ctx).history(a),
	config_show: (ctx, a: { targets?: ConfigFileName[] }) => service(ctx).show(a),
};
