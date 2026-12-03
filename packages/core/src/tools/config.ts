import type { ConfigChange } from "@houseview/protocol";
import type { ConfigService } from "../config/service.js";
import { type HandlerTable, type ToolContext, ToolFailed } from "./context.js";

const notYet = (): never => {
	throw new ToolFailed("还没实现");
};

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
	config_show: () => ({}),
	config_apply: notYet,
	config_undo: notYet,
};
