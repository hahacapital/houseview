// Subpath import: the core barrel would pull in better-sqlite3 and the stores.
import {
	DaemonNotRunning,
	rpc,
	toolCallTimeoutMs,
} from "@houseview/core/daemon/client";
import { TOOL_SPECS, toolJsonSchema } from "@houseview/protocol";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const VERSION = "0.0.0";
/** zRpcParams accepts at most this many characters of client name. */
const MAX_CLIENT = 100;

function message(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

function errorResult(message: string) {
	return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export function createShim(o: { home: string; token?: string }): Server {
	// An empty string is still a token (and an invalid one): never treat it
	// as absent, which would grant the main agent's full scope.
	const token = o.token;
	const auth = token !== undefined ? { token } : {};
	const server = new Server(
		{ name: "houseview", version: VERSION },
		{ capabilities: { tools: {} } },
	);

	// MCP clientInfo.name from initialize; the daemon uses it to tell Claude
	// Code from Codex (e.g. how config_apply gets confirmed).
	const who = (): { client?: string } => {
		const name = server.getClientVersion()?.name;
		return name ? { client: name.slice(0, MAX_CLIENT) } : {};
	};

	server.setRequestHandler(ListToolsRequestSchema, async () => {
		try {
			const r = (await rpc(o.home, "tools.list", { ...auth, ...who() })) as {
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
				if (token !== undefined) return { tools: [] };
				return {
					tools: TOOL_SPECS.map((t) => ({
						name: t.name,
						description: t.description,
						inputSchema: toolJsonSchema(t) as { type: "object" },
					})),
				};
			}
			process.stderr.write(`houseview-mcp: tools.list failed: ${message(e)}\n`);
			return { tools: [] };
		}
	});

	server.setRequestHandler(CallToolRequestSchema, async (req) => {
		try {
			const r = (await rpc(
				o.home,
				"tools.call",
				{
					...auth,
					...who(),
					name: req.params.name,
					arguments: req.params.arguments ?? {},
				},
				{ timeoutMs: toolCallTimeoutMs(req.params.name) },
			)) as { result?: unknown };
			return {
				content: [
					{ type: "text" as const, text: JSON.stringify(r.result ?? null) },
				],
				// MCP requires structuredContent to be an object; wrap arrays/scalars.
				structuredContent:
					typeof r.result === "object" &&
					r.result !== null &&
					!Array.isArray(r.result)
						? (r.result as Record<string, unknown>)
						: { result: r.result ?? null },
			};
		} catch (e) {
			return errorResult(message(e));
		}
	});

	return server;
}
