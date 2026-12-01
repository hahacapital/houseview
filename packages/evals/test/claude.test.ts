import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	claudeArgs,
	type HarnessRun,
	parseClaudeStream,
} from "../src/index.js";

const FIX = join(import.meta.dirname, "fixtures");
const stream = readFileSync(join(FIX, "claude-stream.jsonl"), "utf8");

const run: HarnessRun = {
	prompt: "CPI 最近怎么样？",
	workdir: "/tmp/w",
	caseHome: "/tmp/h",
	model: "claude-haiku-5-5",
	budgetUsd: 0.5,
	maxTurns: 7,
	timeoutMs: 60_000,
	shim: { command: "/x/tsx", args: ["/x/main.ts"] },
	rawOut: "/tmp/raw.jsonl",
};

/** Rewrite the line(s) of the fixture whose `type` matches. */
function edit(
	type: string,
	f: (o: Record<string, unknown>) => void,
	text = stream,
): string {
	return text
		.split("\n")
		.map((l) => {
			if (!l.trim()) return l;
			const o = JSON.parse(l) as Record<string, unknown>;
			if (o.type !== type) return l;
			f(o);
			return JSON.stringify(o);
		})
		.join("\n");
}

describe("claudeArgs", () => {
	it("matches the verified flag list item by item", () => {
		expect(claudeArgs(run, "/tmp/cfg/mcp.json")).toEqual([
			"-p",
			"CPI 最近怎么样？",
			"--output-format",
			"stream-json",
			"--verbose",
			"--setting-sources",
			"",
			"--strict-mcp-config",
			"--mcp-config",
			"/tmp/cfg/mcp.json",
			"--tools",
			"",
			"--allowedTools",
			"mcp__houseview",
			"--permission-mode",
			"dontAsk",
			"--max-turns",
			"7",
			"--max-budget-usd",
			"0.5",
			"--no-session-persistence",
			"--model",
			"claude-haiku-5-5",
		]);
	});

	it("omits --model when none is given", () => {
		const a = claudeArgs({ ...run, model: undefined }, "/c.json");
		expect(a).not.toContain("--model");
		expect(a.at(-1)).toBe("--no-session-persistence");
	});
});

describe("parseClaudeStream", () => {
	it("parses the recorded stream", () => {
		const t = parseClaudeStream(stream);
		expect(t.status).toBe("ok");
		expect(t.error).toBeUndefined();
		expect(t.toolCalls).toEqual([
			{
				name: "series_search",
				args: { q: "CPI" },
				result: '{"result":[]}',
				isError: false,
			},
		]);
		expect(t.shellCalls).toBe(0);
		expect(t.answer).toBe('在 houseview 中搜索 "CPI" 没有返回任何序列结果。');
		expect(t.costUsd).toBeGreaterThan(0);
		expect(t.costUsd).toBeCloseTo(0.00175121, 8);
		expect(t.costEstimated).toBe(true);
		expect(t.model).toBe("claude-haiku-5-5");
		expect(t.tokens).toEqual({
			input: 4 + 8136 + 8011,
			output: 87,
			cachedInput: 8011,
		});
	});

	it("ignores unknown event types and junk lines", () => {
		const t = parseClaudeStream(
			`not json\n{"type":"mystery","x":1}\n${stream}`,
		);
		expect(t.status).toBe("ok");
	});

	it("extra mcp server -> env_leak", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				(o.mcp_servers as unknown[]).push({
					name: "github",
					status: "connected",
				});
			}),
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/github/);
	});

	it("non-builtin plugin -> env_leak", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				(o.plugins as unknown[]).push({
					name: "my-plugin",
					path: "/home/me/.claude/plugins/my-plugin",
				});
			}),
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/my-plugin/);
	});

	it("non-houseview tool -> env_leak", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				(o.tools as unknown[]).push("Bash");
			}),
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/Bash/);
	});

	it("missing init -> env_leak (isolation unverified)", () => {
		const t = parseClaudeStream(
			stream
				.split("\n")
				.filter((l) => !l.includes('"subtype":"init"'))
				.join("\n"),
		);
		expect(t.status).toBe("env_leak");
	});

	it("error_max_budget_usd -> over_budget", () => {
		const t = parseClaudeStream(
			edit("result", (o) => {
				o.subtype = "error_max_budget_usd";
			}),
		);
		expect(t.status).toBe("over_budget");
	});

	it("error_max_turns -> max_turns; other subtypes -> error", () => {
		expect(
			parseClaudeStream(
				edit("result", (o) => {
					o.subtype = "error_max_turns";
				}),
			).status,
		).toBe("max_turns");
		expect(
			parseClaudeStream(
				edit("result", (o) => {
					o.subtype = "error_during_execution";
				}),
			).status,
		).toBe("error");
	});

	it("no result line -> error", () => {
		const t = parseClaudeStream(
			stream
				.split("\n")
				.filter((l) => !l.startsWith('{"duration_api_ms"'))
				.join("\n"),
		);
		expect(t.status).toBe("error");
		expect(t.error).toBeTruthy();
	});

	it("non-houseview tool_use counts as a shell call, errors map to isError", () => {
		const extra = JSON.stringify({
			type: "assistant",
			message: {
				model: "claude-haiku-5-5",
				content: [
					{
						type: "tool_use",
						id: "t2",
						name: "Bash",
						input: { command: "ls" },
					},
					{
						type: "tool_use",
						id: "t3",
						name: "mcp__houseview__series_query",
						input: { id: "x" },
					},
				],
			},
		});
		const res = JSON.stringify({
			type: "user",
			message: {
				content: [
					{ type: "tool_result", tool_use_id: "t2", content: "denied" },
					{
						type: "tool_result",
						tool_use_id: "t3",
						is_error: true,
						content: [
							{ type: "text", text: "bad " },
							{ type: "text", text: "id" },
						],
					},
				],
			},
		});
		const lines = stream.split("\n");
		lines.splice(4, 0, extra, res);
		const t = parseClaudeStream(lines.join("\n"));
		expect(t.shellCalls).toBe(1);
		expect(t.toolCalls.map((c) => c.name)).toEqual([
			"series_search",
			"series_query",
		]);
		expect(t.toolCalls[1]).toEqual({
			name: "series_query",
			args: { id: "x" },
			result: "bad id",
			isError: true,
		});
	});
});
