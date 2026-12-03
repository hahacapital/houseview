import { describe, expect, it } from "vitest";
import { RPC_ERR, zRpcParams, zRpcRequest } from "../src/index.js";

describe("rpc", () => {
	it("requires jsonrpc 2.0", () => {
		expect(
			zRpcRequest.safeParse({ id: 1, method: "daemon.status" }).success,
		).toBe(false);
		expect(
			zRpcRequest.safeParse({ jsonrpc: "2.0", id: 1, method: "daemon.status" })
				.success,
		).toBe(true);
	});
	it("token.issue needs at least one scope", () => {
		expect(
			zRpcParams["token.issue"].safeParse({ scopes: [], ttl_sec: 60 }).success,
		).toBe(false);
	});
	it("codes and params", () => {
		expect(RPC_ERR.forbidden).toBe(-32002);
		expect(
			zRpcParams["tools.call"].safeParse({ name: "x", arguments: {} }).success,
		).toBe(true);
		expect(zRpcParams["tools.call"].safeParse({ arguments: {} }).success).toBe(
			false,
		);
		expect(
			zRpcParams["token.issue"].safeParse({ scopes: ["news"], ttl_sec: 60 })
				.success,
		).toBe(true);
		expect(
			zRpcParams["token.issue"].safeParse({ scopes: ["bad"], ttl_sec: 60 })
				.success,
		).toBe(false);
	});
	it("tools.list and tools.call carry the MCP client name", () => {
		for (const m of ["tools.list", "tools.call"] as const) {
			const base = m === "tools.call" ? { name: "x", arguments: {} } : {};
			expect(
				zRpcParams[m].parse({ ...base, client: "codex-mcp-client" }).client,
			).toBe("codex-mcp-client");
			expect(
				zRpcParams[m].safeParse({ ...base, client: "x".repeat(101) }).success,
			).toBe(false);
		}
	});
});
