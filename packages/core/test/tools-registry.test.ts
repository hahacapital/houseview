import { TOOL_SPECS } from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { EventStore } from "../src/store/events.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { atEt } from "../src/time.js";
import type { ToolContext } from "../src/tools/context.js";
import { callTool, listTools, ToolError } from "../src/tools/registry.js";

const ctx: ToolContext = {
	ledger: undefined as never,
	series: new SqliteSeriesStore(":memory:"),
	events: new EventStore(":memory:"),
	clock: () => atEt("2026-07-20", "12:00"),
	dataengine: undefined as never,
	home: "",
};

async function codeOf(p: Promise<unknown>) {
	try {
		await p;
	} catch (e) {
		if (e instanceof ToolError) return [e.code, e.rpcCode, e.message];
		throw e;
	}
	return null;
}

describe("registry", () => {
	test("listTools filters by scope", () => {
		expect(listTools(["news"]).map((t) => t.name)).toEqual(["news_query"]);
		expect(listTools("all")).toEqual([...TOOL_SPECS]);
	});
	test("forbidden", async () => {
		expect(await codeOf(callTool(ctx, "portfolio_get", {}, ["news"]))).toEqual([
			"forbidden",
			-32002,
			"工具 portfolio_get 不在凭证范围内",
		]);
	});
	test("unknown tool", async () => {
		const r = await codeOf(callTool(ctx, "nope", {}, "all"));
		expect(r?.slice(0, 2)).toEqual(["unknown_tool", -32601]);
	});
	test("invalid args", async () => {
		const r = await codeOf(callTool(ctx, "news_query", { since: 5 }, "all"));
		expect(r?.slice(0, 2)).toEqual(["invalid_args", -32602]);
	});
	test("dispatches", async () => {
		const out = (await callTool(
			ctx,
			"news_query",
			{ since: "2026-07-01T00:00:00Z" },
			["news"],
		)) as { untrusted: boolean };
		expect(out.untrusted).toBe(true);
	});
	test("failed wraps without leaking", async () => {
		const bad = {
			...ctx,
			events: {
				queryNews: () => {
					throw new Error("boom https://secret.test?key=abc");
				},
			} as unknown as EventStore,
		};
		const r = await codeOf(
			callTool(bad, "news_query", { since: "2026-07-01T00:00:00Z" }, "all"),
		);
		expect(r?.slice(0, 2)).toEqual(["failed", -32003]);
		expect(String(r?.[2])).not.toMatch(/secret|https/);
	});
});

describe("arg errors", () => {
	test("tool-level arg error -> invalid_args", async () => {
		const r = await codeOf(
			callTool(
				ctx,
				"portfolio_changes",
				{ from: "2026-03-10", to: "2026-03-01" },
				"all",
			),
		);
		expect(r?.slice(0, 2)).toEqual(["invalid_args", -32602]);
		expect(String(r?.[2])).toMatch(/from/);
	});
	test("handler ZodError -> invalid_args, no input echo", async () => {
		const bad = {
			...ctx,
			events: {
				queryNews: () => z.object({ secret: z.string() }).parse({ secret: 1 }),
			} as unknown as EventStore,
		};
		const r = await codeOf(
			callTool(bad, "news_query", { since: "2026-07-01T00:00:00Z" }, "all"),
		);
		expect(r?.slice(0, 2)).toEqual(["invalid_args", -32602]);
		expect(String(r?.[2])).toBe("secret");
	});
});
