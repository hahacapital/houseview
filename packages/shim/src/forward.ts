import { DaemonNotRunning, RpcError, rpc } from "@houseview/core";
import { TOOL_SPECS, toolJsonSchema } from "@houseview/protocol";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const VERSION = "0.0.0";

function errorResult(message: string) {
	return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export function createShim(o: { home: string; token?: string }): Server {
	const token = o.token || undefined;
	const server = new Server(
		{ name: "houseview", version: VERSION },
		{ capabilities: { tools: {} } },
	);

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		try {
			const r = (await rpc(o.home, "tools.list", token ? { token } : {})) as {
				tools: { name: string; description: string; inputSchema: object }[];
			};
			return {
				tools: r.tools as unknown as {
					name: string;
					description: string;
					inputSchema: { type: "object" };
				}[],
			};
		} catch (e) {
			if (e instanceof DaemonNotRunning) {
				if (token) return { tools: [] };
				return {
					tools: TOOL_SPECS.map((t) => ({
						name: t.name,
						description: t.description,
						inputSchema: toolJsonSchema(t) as { type: "object" },
					})),
				};
			}
			throw e;
		}
	});

	server.setRequestHandler(CallToolRequestSchema, async (req) => {
		try {
			const r = (await rpc(o.home, "tools.call", {
				...(token ? { token } : {}),
				name: req.params.name,
				arguments: req.params.arguments ?? {},
			})) as { result: unknown };
			return {
				content: [{ type: "text" as const, text: JSON.stringify(r.result) }],
				// MCP requires structuredContent to be an object; wrap arrays/scalars.
				structuredContent:
					typeof r.result === "object" &&
					r.result !== null &&
					!Array.isArray(r.result)
						? (r.result as Record<string, unknown>)
						: { result: r.result },
			};
		} catch (e) {
			if (e instanceof RpcError || e instanceof DaemonNotRunning)
				return errorResult(e.message);
			throw e;
		}
	});

	return server;
}
