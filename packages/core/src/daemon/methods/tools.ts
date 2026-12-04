import { toolJsonSchema, zRpcParams } from "@houseview/protocol";
import { callTool, listTools, ToolError } from "../../tools/registry.js";
import { defineMethod, RpcError } from "./method.js";

export const toolsList = defineMethod({
	name: "tools.list",
	params: zRpcParams["tools.list"],
	mainOnly: false,
	handler: (svc, _p, caller) => ({
		result: {
			tools: listTools(caller.scopes, svc.ctx.toolSpecs).map((t) => ({
				name: t.name,
				description: t.description,
				inputSchema: toolJsonSchema(t),
			})),
		},
	}),
});

export const toolsCall = defineMethod({
	name: "tools.call",
	params: zRpcParams["tools.call"],
	mainOnly: false,
	handler: async (svc, p, caller) => {
		try {
			const result = await callTool(
				svc.ctx,
				p.name,
				p.arguments,
				caller.scopes,
				{ client: caller.client, token: caller.token },
			);
			return { result: { result } };
		} catch (e) {
			if (e instanceof ToolError) throw new RpcError(e.rpcCode, e.message);
			throw e;
		}
	},
});
