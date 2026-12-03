import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	claudeArgs,
	type HarnessRun,
	parseClaudeStream,
	skillReferencesPrompt,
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

	it("houseview not connected or without tools -> error, not env_leak", () => {
		const cases: [string, (o: Record<string, unknown>) => void, RegExp][] = [
			[
				"failed",
				(o) => {
					o.mcp_servers = [{ name: "houseview", status: "failed" }];
				},
				/houseview.*failed/,
			],
			[
				"pending",
				(o) => {
					o.mcp_servers = [{ name: "houseview", status: "pending" }];
				},
				/houseview.*pending/,
			],
			[
				"absent",
				(o) => {
					o.mcp_servers = [];
				},
				/houseview/,
			],
			[
				"no tools",
				(o) => {
					o.tools = [];
				},
				/no houseview tools/,
			],
		];
		for (const [name, f, re] of cases) {
			const t = parseClaudeStream(edit("system", f));
			expect(t.status, name).toBe("error");
			expect(t.error, name).toMatch(re);
		}
	});

	it("a leak still wins over a failed houseview server", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				o.mcp_servers = [
					{ name: "houseview", status: "failed" },
					{ name: "github", status: "connected" },
				];
			}),
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/github/);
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

	it("is_error with subtype success -> error carrying the result text", () => {
		const t = parseClaudeStream(
			edit("result", (o) => {
				o.is_error = true;
				o.result = "Claude AI usage limit reached|1796142000";
			}),
		);
		expect(t.status).toBe("error");
		expect(t.error).toBe("Claude AI usage limit reached|1796142000");
		expect(t.answer).toBe("");
	});

	it("init without mcp_servers/plugins/tools -> env_leak (fail closed)", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				delete o.mcp_servers;
				delete o.plugins;
				delete o.tools;
			}),
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/init\.mcp_servers missing/);
		expect(t.error).toMatch(/init\.plugins missing/);
		expect(t.error).toMatch(/init\.tools missing/);
	});

	it("non-array init field -> env_leak", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				o.tools = "mcp__houseview__series_search";
			}),
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/init\.tools missing/);
	});

	it("every init is checked: leaky init then clean init -> env_leak", () => {
		const lines = stream.split("\n");
		const init = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
		const leaky = { ...init, tools: [...(init.tools as string[]), "Bash"] };
		lines.unshift(JSON.stringify(leaky));
		const t = parseClaudeStream(lines.join("\n"));
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/Bash/);
	});

	it("leaky init without a result event -> env_leak", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				(o.tools as unknown[]).push("Bash");
			})
				.split("\n")
				.filter((l) => !l.startsWith('{"duration_api_ms"'))
				.join("\n"),
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/Bash/);
	});

	it("no init and no result (early failure) stays error, not env_leak", () => {
		expect(parseClaudeStream("").status).toBe("error");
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

describe("claude with the plugin", () => {
	const PLUGIN = "/repo/plugin";
	const prun: HarnessRun = { ...run, pluginDir: PLUGIN };
	const pluginInit = (o: Record<string, unknown>) => {
		(o.plugins as unknown[]).push({
			name: "houseview",
			path: PLUGIN,
			source: "houseview@inline",
		});
		(o.tools as unknown[]).push("Skill");
	};
	const skillUse = (skill: string) =>
		[
			JSON.stringify({
				type: "assistant",
				message: {
					model: "claude-haiku-5-5",
					content: [
						{ type: "tool_use", id: "sk1", name: "Skill", input: { skill } },
					],
				},
			}),
			JSON.stringify({
				type: "user",
				message: {
					content: [
						{
							type: "tool_result",
							tool_use_id: "sk1",
							content: `Launching skill: ${skill}`,
						},
					],
				},
			}),
			JSON.stringify({
				type: "user",
				message: {
					content: [
						{
							type: "text",
							text: "Base directory for this skill: /repo/plugin/skills/x\n\n正文",
						},
					],
				},
			}),
		].join("\n");
	const hook = [
		{
			type: "system",
			subtype: "hook_started",
			hook_name: "SessionStart:startup",
			hook_event: "SessionStart",
		},
		{
			type: "system",
			subtype: "hook_response",
			hook_name: "SessionStart:startup",
			hook_event: "SessionStart",
			output: "规则",
		},
	]
		.map((e) => JSON.stringify(e))
		.join("\n");
	/** init with the plugin, a hook before it, a Skill load after it */
	const withPlugin = (skill = "houseview:portfolio", f = pluginInit) => {
		const lines = edit("system", f).split("\n");
		lines.splice(1, 0, skillUse(skill));
		return `${hook}\n${lines.join("\n")}`;
	};

	it("adds --plugin-dir and --tools Skill; keeps the strict MCP config", () => {
		const a = claudeArgs(prun, "/tmp/cfg/mcp.json");
		expect(a.slice(5, 17)).toEqual([
			"--setting-sources",
			"",
			"--plugin-dir",
			PLUGIN,
			"--strict-mcp-config",
			"--mcp-config",
			"/tmp/cfg/mcp.json",
			"--tools",
			"Skill",
			"--allowedTools",
			"mcp__houseview",
			"--permission-mode",
		]);
		expect(claudeArgs(run, "/c.json")).not.toContain("--plugin-dir");
	});

	it("appends the skills' reference files to the system prompt", () => {
		const a = claudeArgs(prun, "/tmp/cfg/mcp.json", "参考");
		expect(a.slice(-5, -1)).toEqual([
			"--no-session-persistence",
			"--append-system-prompt",
			"参考",
			"--model",
		]);
		// not without the plugin, and not when there is nothing to append
		expect(claudeArgs(run, "/c.json", "参考")).not.toContain(
			"--append-system-prompt",
		);
		expect(claudeArgs(prun, "/c.json", "")).not.toContain(
			"--append-system-prompt",
		);
	});

	it("skillReferencesPrompt: every non-SKILL.md .md, under skill/file headings", () => {
		const dir = mkdtempSync(join(tmpdir(), "hv-refs-"));
		try {
			const w = (rel: string, text: string) => {
				mkdirSync(join(dir, "skills", rel, ".."), { recursive: true });
				writeFileSync(join(dir, "skills", rel), text);
			};
			w("b/SKILL.md", "---\nname: b\n---\nbody");
			w("b/ref.md", "\nB 参考\n");
			w("b/notes.txt", "not markdown");
			w("a/SKILL.md", "a");
			w("a/z.md", "A z");
			w("a/deep/x.md", "A deep");
			w("c/SKILL.md", "c");
			expect(skillReferencesPrompt(dir)).toBe(
				[
					"评测环境没有读文件的工具，下面预先给出 Houseview 技能的参考文件。",
					"### a/deep/x.md\n\nA deep",
					"### a/z.md\n\nA z",
					"### b/ref.md\n\nB 参考",
				].join("\n\n"),
			);
			rmSync(join(dir, "skills", "a"), { recursive: true });
			rmSync(join(dir, "skills", "b"), { recursive: true });
			expect(skillReferencesPrompt(dir)).toBe("");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("one houseview plugin, its skill loads and hook: ok, skills recorded", () => {
		const t = parseClaudeStream(withPlugin(), { pluginDir: PLUGIN });
		expect(t.error).toBeUndefined();
		expect(t.status).toBe("ok");
		expect(t.shellCalls).toBe(0);
		expect(t.skills).toEqual(["houseview:portfolio"]);
		expect(t.toolCalls.map((c) => c.name)).toEqual(["series_search"]);
	});

	it("tools with the plugin prefix are normalized", () => {
		const text = withPlugin()
			.replaceAll("mcp__houseview__", "mcp__plugin_houseview_houseview__")
			.replace(
				'"name":"houseview","status"',
				'"name":"plugin:houseview:houseview","status"',
			);
		const t = parseClaudeStream(text, { pluginDir: PLUGIN });
		expect(t.error).toBeUndefined();
		expect(t.status).toBe("ok");
		expect(t.toolCalls.map((c) => c.name)).toEqual(["series_search"]);
	});

	it("a second plugin is env_leak", () => {
		const t = parseClaudeStream(
			withPlugin("houseview:portfolio", (o) => {
				pluginInit(o);
				(o.plugins as unknown[]).push({
					name: "other",
					path: "/home/me/other",
					source: "other@inline",
				});
			}),
			{ pluginDir: PLUGIN },
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/other/);
	});

	it("a houseview plugin from another directory is env_leak", () => {
		const t = parseClaudeStream(
			withPlugin("houseview:portfolio", (o) => {
				(o.plugins as unknown[]).push({
					name: "houseview",
					path: "/home/me/.claude/plugins/houseview",
					source: "houseview@market",
				});
				(o.tools as unknown[]).push("Skill");
			}),
			{ pluginDir: PLUGIN },
		);
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/\/home\/me\/.claude\/plugins\/houseview/);
	});

	it("a skill outside houseview is env_leak naming it", () => {
		const t = parseClaudeStream(withPlugin("dataviz"), { pluginDir: PLUGIN });
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/dataviz/);
	});

	it("plugin missing from init is an error, not a leak", () => {
		const t = parseClaudeStream(
			edit("system", (o) => {
				(o.tools as unknown[]).push("Skill");
			}),
			{ pluginDir: PLUGIN },
		);
		expect(t.status).toBe("error");
		expect(t.error).toMatch(/houseview plugin/);
	});

	it("without the plugin, Skill and the houseview plugin are leaks as before", () => {
		const t = parseClaudeStream(withPlugin());
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/Skill/);
		expect(t.error).toMatch(/houseview/);
	});
});
