import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
	binVersion,
	claudeLogin,
	finish,
	harnessEnv,
	parseClaude,
	saveRaw,
	spawnCapture,
	spawnFailure,
} from "@houseview/core/harness";
import type { Harness, HarnessRun, Transcript } from "./types.js";

export { claudeLogin, parseClaudeStream } from "@houseview/core/harness";

/**
 * Flag set verified against claude in PROBE.md, in order. With the plugin
 * (PROBE.md 计划 5 F3–F5): `--plugin-dir` loads its skills and hook, while
 * the MCP server still comes from `--strict-mcp-config --mcp-config` (strict
 * blocks the plugin's own server; dropping strict lets the account's
 * claude.ai connectors in), so the tool prefix stays `mcp__houseview__`.
 * `--tools Skill` is the least that lets the model load a skill.
 */
export function claudeArgs(
	r: HarnessRun,
	mcpConfigPath: string,
	/** Plugin mode: text for --append-system-prompt (skillReferencesPrompt). */
	appendSystemPrompt = "",
): string[] {
	const a = [
		"-p",
		r.prompt,
		"--output-format",
		"stream-json",
		"--verbose",
		"--setting-sources",
		"",
		...(r.pluginDir ? ["--plugin-dir", r.pluginDir] : []),
		"--strict-mcp-config",
		"--mcp-config",
		mcpConfigPath,
		"--tools",
		r.pluginDir ? "Skill" : "",
		"--allowedTools",
		"mcp__houseview",
		"--permission-mode",
		"dontAsk",
		"--max-turns",
		String(r.maxTurns),
		"--max-budget-usd",
		String(r.budgetUsd),
		"--no-session-persistence",
	];
	if (r.pluginDir && appendSystemPrompt)
		a.push("--append-system-prompt", appendSystemPrompt);
	if (r.model) a.push("--model", r.model);
	return a;
}

const REFERENCES_PREFACE =
	"评测环境没有读文件的工具，下面预先给出 Houseview 技能的参考文件。";

/**
 * Plugin mode runs with `--tools Skill` only, so the model can load a SKILL.md
 * but not read the reference files it points to (codex gets them in AGENTS.md).
 * They go into the system prompt instead: every .md under `<pluginDir>/skills/*`
 * other than SKILL.md, under `### <skill>/<file>`. "" when there are none.
 */
export function skillReferencesPrompt(pluginDir: string): string {
	const root = join(pluginDir, "skills");
	if (!existsSync(root)) return "";
	const parts: string[] = [];
	const walk = (d: string): void => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		)) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile() && e.name.endsWith(".md") && e.name !== "SKILL.md")
				parts.push(
					`### ${relative(root, p).split(sep).join("/")}\n\n${readFileSync(p, "utf8").trim()}`,
				);
		}
	};
	for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
	))
		if (e.isDirectory()) walk(join(root, e.name));
	return parts.length > 0 ? [REFERENCES_PREFACE, ...parts].join("\n\n") : "";
}

export function claudeHarness(bin = "claude"): Harness {
	return {
		name: "claude",
		version: () => binVersion(bin),
		preflight: () => claudeLogin(bin),
		async run(r: HarnessRun): Promise<Transcript> {
			// MCP config lives outside the workdir so the agent cannot see it
			const cfgDir = mkdtempSync(join(tmpdir(), "hv-claude-mcp-"));
			try {
				const cfg = join(cfgDir, "mcp.json");
				writeFileSync(
					cfg,
					JSON.stringify({
						mcpServers: {
							houseview: {
								command: r.shim.command,
								args: r.shim.args,
								env: { HOUSEVIEW_HOME: r.caseHome },
							},
						},
					}),
				);
				let cap: Awaited<ReturnType<typeof spawnCapture>>;
				try {
					const refs = r.pluginDir ? skillReferencesPrompt(r.pluginDir) : "";
					cap = await spawnCapture(bin, claudeArgs(r, cfg, refs), {
						cwd: r.workdir,
						env: harnessEnv(process.env, r.caseHome, r.passEnv),
						timeoutMs: r.timeoutMs,
						signal: r.signal,
					});
				} catch (e) {
					return spawnFailure("claude", e);
				}
				saveRaw(r.rawOut, cap.stdout);
				const { t, hasResult, sticky } = parseClaude(cap.stdout, r.pluginDir);
				return finish("claude", cap, t, hasResult, sticky);
			} finally {
				rmSync(cfgDir, { recursive: true, force: true });
			}
		},
	};
}
