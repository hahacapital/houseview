import type { DaemonServices } from "../daemon/services.js";
import { runsList, spendSource, spendSummary } from "../runner/spend.js";
import { type HandlerTable, type ToolContext, ToolFailed } from "./context.js";

function push(ctx: ToolContext) {
	const s = ctx.services?.push;
	if (s === undefined)
		throw new ToolFailed(
			"推送服务没有启用：push_test 只在 Houseview daemon 里可用",
		);
	return s;
}

function daemon(ctx: ToolContext, tool: string): DaemonServices {
	const s = ctx.services;
	if (s === undefined)
		throw new ToolFailed(`${tool} 只在 Houseview daemon 里可用`);
	return s;
}

/** Handlers for protocol/src/tools/runs.ts (plan 6 parts D, F, G). */
export const RUNS_HANDLERS: HandlerTable = {
	push_test: (ctx) => push(ctx).test(),
	spend_summary: (ctx, a: { month?: string }) =>
		spendSummary(spendSource(daemon(ctx, "spend_summary")), a.month),
	runs_list: (ctx, a: { limit: number; kind?: string }) =>
		runsList(daemon(ctx, "runs_list"), a),
};
