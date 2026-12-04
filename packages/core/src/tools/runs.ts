import type { WorkflowArgs } from "../orchestrator/coordinator.js";
import { WorkflowError } from "../orchestrator/coordinator.js";
import type { WorkflowName } from "../orchestrator/workflow.js";
import { type HandlerTable, type ToolContext, ToolFailed } from "./context.js";

function push(ctx: ToolContext) {
	const s = ctx.services?.push;
	if (s === undefined)
		throw new ToolFailed(
			"推送服务没有启用：push_test 只在 Houseview daemon 里可用",
		);
	return s;
}

function workflows(ctx: ToolContext) {
	const w = ctx.services?.workflows;
	if (w === undefined)
		throw new ToolFailed(
			"固定流程没有启用：workflow 工具只在 Houseview daemon 里可用",
		);
	return w;
}

/** A coordinator refusal is a failure the user should read as is. */
async function refusals<T>(f: () => T | Promise<T>): Promise<T> {
	try {
		return await f();
	} catch (e) {
		if (e instanceof WorkflowError) throw new ToolFailed(e.message);
		throw e;
	}
}

/** Handlers for protocol/src/tools/runs.ts (plan 6 parts D, F, G). */
export const RUNS_HANDLERS: HandlerTable = {
	push_test: (ctx) => push(ctx).test(),
	workflow_start: (ctx, a: { name: WorkflowName; args: WorkflowArgs }) =>
		refusals(() => workflows(ctx).startFromTool(a.name, a.args)),
	workflow_wait: (ctx, a: { run_id: string; timeout_sec: number }) =>
		refusals(() => workflows(ctx).wait(a.run_id, a.timeout_sec)),
	workflow_answer: (
		ctx,
		a: {
			run_id: string;
			step: string;
			answers: { id: string; text: string }[];
		},
	) => refusals(() => workflows(ctx).answer(a.run_id, a.step, a.answers)),
};
