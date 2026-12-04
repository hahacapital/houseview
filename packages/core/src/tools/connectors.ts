import type { ConnectorSpec, IsoDate } from "@houseview/protocol";
import type { AgentConnectors } from "../sandbox/agent.js";
import { type HandlerTable, type ToolContext, ToolFailed } from "./context.js";

function service(ctx: ToolContext): AgentConnectors {
	const s = ctx.services?.connectors;
	if (s === undefined)
		throw new ToolFailed(
			"连接器服务没有启用：连接器工具只在 Houseview daemon 里可用",
		);
	return s;
}

/** Handlers for protocol/src/tools/connectors.ts (plan 6 part I). */
export const CONNECTORS_HANDLERS: HandlerTable = {
	connector_propose: (ctx, a: { spec: ConnectorSpec; code: string }) =>
		service(ctx).propose(a.spec, a.code),
	connector_test: (
		ctx,
		a: { id: string; staging_sha256: string; since?: IsoDate },
	) => service(ctx).test(a.id, a.staging_sha256, a.since),
};
