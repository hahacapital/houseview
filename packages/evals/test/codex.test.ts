import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	codexArgs,
	type HarnessRun,
	loadPrices,
	parseCodexEvents,
	repoRoot,
} from "../src/index.js";

const FIX = join(import.meta.dirname, "fixtures");
const events = readFileSync(join(FIX, "codex-events.jsonl"), "utf8");
const PRICES = join(repoRoot(), "evals", "prices.yaml");

const run: HarnessRun = {
	prompt: "CPI 最近怎么样？",
	workdir: "/tmp/w",
	caseHome: "/tmp/h",
	model: "gpt-6-luna",
	budgetUsd: 0.5,
	maxTurns: 7,
	timeoutMs: 60_000,
	shim: { command: "/x/tsx", args: ["/x/main.ts", "--flag"] },
	rawOut: "/tmp/raw.jsonl",
};

describe("codexArgs", () => {
	it("matches the verified flag list item by item", () => {
		expect(codexArgs(run)).toEqual([
			"exec",
			"--json",
			"--ephemeral",
			"--skip-git-repo-check",
			"--ignore-user-config",
			"--sandbox",
			"read-only",
			"-C",
			"/tmp/w",
			"-c",
			'mcp_servers.houseview.command="/x/tsx"',
			"-c",
			'mcp_servers.houseview.args=["/x/main.ts","--flag"]',
			"-c",
			'mcp_servers.houseview.env={HOUSEVIEW_HOME="/tmp/h"}',
			"-c",
			"mcp_servers.houseview.tool_timeout_sec=360",
			"-c",
			'mcp_servers.houseview.default_tools_approval_mode="approve"',
			"-c",
			'approval_policy="never"',
			"--disable",
			"apps",
			"--disable",
			"plugins",
			"--disable",
			"remote_plugin",
			"--disable",
			"hooks",
			"--disable",
			"tool_suggest",
			"--disable",
			"skill_search",
			"--disable",
			"browser_use",
			"--disable",
			"computer_use",
			"--disable",
			"shell_tool",
			"--disable",
			"view_image",
			"-c",
			"skills.include_instructions=false",
			"-c",
			'web_search="disabled"',
			"-m",
			"gpt-6-luna",
			"--",
			"CPI 最近怎么样？",
		]);
	});

	it("omits -m when no model is given and escapes TOML strings", () => {
		const a = codexArgs({
			...run,
			model: undefined,
			caseHome: '/tmp/a "b"\\c',
		});
		expect(a).not.toContain("-m");
		expect(a).toContain(
			'mcp_servers.houseview.env={HOUSEVIEW_HOME="/tmp/a \\"b\\"\\\\c"}',
		);
	});
});

describe("loadPrices", () => {
	it("reads the committed price table", () => {
		const p = loadPrices(PRICES);
		expect(p.default_model).toBeTruthy();
		expect(p.codex[p.default_model]).toBeDefined();
	});
});

describe("parseCodexEvents", () => {
	const { codex: prices } = loadPrices(PRICES);

	it("parses the recorded events", () => {
		const t = parseCodexEvents(events, prices, "gpt-6-luna");
		expect(t.status).toBe("ok");
		expect(t.toolCalls).toEqual([
			{
				name: "series_search",
				args: { q: "CPI" },
				result: "[]",
				isError: false,
			},
		]);
		expect(t.shellCalls).toBe(0);
		expect(t.answer).toBe(
			"Houseview 的 `series_search` 搜索 CPI 后没有返回匹配的数据序列。",
		);
		expect(t.tokens).toEqual({
			input: 54854,
			output: 123,
			cachedInput: 39680,
		});
		const p = prices["gpt-6-luna"];
		if (!p) throw new Error("gpt-6-luna missing from prices.yaml");
		const byHand =
			((54854 - 39680) * p.input_per_mtok +
				39680 * p.cached_input_per_mtok +
				123 * p.output_per_mtok) /
			1e6;
		expect(t.costUsd).toBeCloseTo(byHand, 12);
		expect(t.costEstimated).toBe(true);
		expect(t.model).toBe("gpt-6-luna");
	});

	it("unknown model -> costUsd null", () => {
		const t = parseCodexEvents(events, prices, "gpt-unknown");
		expect(t.costUsd).toBeNull();
		expect(t.model).toBe("gpt-unknown");
		expect(t.status).toBe("ok");
	});

	it("sums usage over every turn.completed", () => {
		const two = `${events.trim()}\n{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":3}}\n`;
		const t = parseCodexEvents(two, prices, "gpt-6-luna");
		expect(t.tokens).toEqual({
			input: 54864,
			output: 126,
			cachedInput: 39684,
		});
	});

	it("command_execution / file_change -> env_leak, even if only started (fail closed)", () => {
		// command_execution shape from the 2026-12-02 smoke run (PROBE.md)
		const items = [
			{
				id: "item_9",
				type: "command_execution",
				command: "/bin/bash -lc 'rg --files'",
				aggregated_output: "",
				exit_code: null,
				status: "in_progress",
			},
			{
				id: "item_9",
				type: "file_change",
				changes: [{ path: "/tmp/w/x", kind: "add" }],
				status: "completed",
			},
		];
		for (const item of items) {
			for (const kinds of [
				["item.started", "item.completed"],
				["item.started"],
			]) {
				const lines = events.trim().split("\n");
				lines.splice(
					5,
					0,
					...kinds.map((type) => JSON.stringify({ type, item })),
				);
				const t = parseCodexEvents(lines.join("\n"), prices, "gpt-6-luna");
				expect(t.status).toBe("env_leak");
				expect(t.error).toContain(item.type);
				expect(t.shellCalls).toBe(1);
				expect(t.toolCalls).toHaveLength(1);
			}
		}
	});

	it("failed mcp call -> isError with the error message", () => {
		const failed = events.replace(
			/\{"id":"item_1","type":"mcp_tool_call"([^\n]*)"status":"completed"\}/,
			'{"id":"item_1","type":"mcp_tool_call","server":"houseview","tool":"series_search","arguments":{"q":"CPI"},"result":null,"error":{"message":"MCP tool call requires approval"},"status":"failed"}',
		);
		const t = parseCodexEvents(failed, prices, "gpt-6-luna");
		expect(t.toolCalls).toEqual([
			{
				name: "series_search",
				args: { q: "CPI" },
				result: "MCP tool call requires approval",
				isError: true,
			},
		]);
	});

	it("other mcp server -> env_leak", () => {
		const leak = events.replace(
			'"server":"houseview","tool":"series_search","arguments":{"q":"CPI"},"result":{',
			'"server":"github","tool":"search","arguments":{"q":"CPI"},"result":{',
		);
		const t = parseCodexEvents(leak, prices, "gpt-6-luna");
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/github/);
	});

	it("web search -> env_leak, even if only started (fail closed)", () => {
		// Item shape from the 2026-12-02 smoke run (PROBE.md).
		const item = {
			id: "exec-0",
			type: "web_search",
			query: "JPM 3Q26 earnings",
			action: { type: "search", query: "JPM 3Q26 earnings" },
			results: [],
		};
		for (const kinds of [
			["item.started", "item.completed"],
			["item.started"],
		]) {
			const lines = events.trim().split("\n");
			lines.splice(
				5,
				0,
				...kinds.map((type) => JSON.stringify({ type, item })),
			);
			const t = parseCodexEvents(lines.join("\n"), prices, "gpt-6-luna");
			expect(t.status).toBe("env_leak");
			expect(t.error).toMatch(/web_search/);
			expect(t.toolCalls).toHaveLength(1);
		}
	});

	it("no turn.completed -> error; turn.failed message surfaces", () => {
		const cut = events
			.split("\n")
			.filter((l) => !l.includes("turn.completed"))
			.join("\n");
		expect(parseCodexEvents(cut, prices, "gpt-6-luna").status).toBe("error");
		const failed = `${cut}\n{"type":"turn.failed","error":{"message":"usage limit reached"}}\n`;
		const t = parseCodexEvents(failed, prices, "gpt-6-luna");
		expect(t.status).toBe("error");
		expect(t.error).toMatch(/usage limit reached/);
	});
});

describe("codex with the plugin", () => {
	const skills = [
		"/u/me/.agents/skills/share/SKILL.md",
		'/u/me/.agents/skills/q"x/SKILL.md',
	];
	it("drops include_instructions=false, turns off bundled and every user skill", () => {
		const a = codexArgs({ ...run, pluginDir: "/repo/plugin" }, skills);
		expect(a).not.toContain("skills.include_instructions=false");
		const tail = a.slice(a.indexOf("view_image") + 1);
		expect(tail).toEqual([
			"-c",
			'web_search="disabled"',
			"-c",
			"project_doc_max_bytes=1048576",
			"-c",
			"skills.bundled.enabled=false",
			"-c",
			'skills.config=[{path="/u/me/.agents/skills/share/SKILL.md",enabled=false},{path="/u/me/.agents/skills/q\\"x/SKILL.md",enabled=false}]',
			"-m",
			"gpt-6-luna",
			"--",
			"CPI 最近怎么样？",
		]);
		// without the plugin: unchanged, the user skills are not listed
		expect(codexArgs(run, skills)).toEqual(codexArgs(run));
		expect(codexArgs(run)).toContain("skills.include_instructions=false");
	});
});

describe("codex item types", () => {
	const { codex: prices } = loadPrices(PRICES);
	const withItem = (item: Record<string, unknown>) => {
		const lines = events.trim().split("\n");
		lines.splice(5, 0, JSON.stringify({ type: "item.completed", item }));
		return lines.join("\n");
	};

	it("unknown item types are env_leak naming the type", () => {
		const t = parseCodexEvents(
			withItem({ id: "item_7", type: "collab_tool_call" }),
			prices,
			"gpt-6-luna",
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toContain("collab_tool_call");
	});

	it("reasoning, todo_list and error items are fine", () => {
		for (const type of ["reasoning", "todo_list", "error"]) {
			const t = parseCodexEvents(
				withItem({ id: "item_7", type, text: "x" }),
				prices,
				"gpt-6-luna",
			);
			expect(t.status, type).toBe("ok");
		}
	});
});
