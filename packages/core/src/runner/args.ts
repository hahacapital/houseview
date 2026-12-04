import {
	ALL_TOOL_SPECS,
	type RunSpec,
	type Scope,
	TOOL_SPECS,
} from "@houseview/protocol";
import { DISABLED_FEATURES, toml } from "./harness/codex.js";

/** claude's MCP tool name for a houseview tool under --mcp-config. */
const claudeTool = (name: string) => `mcp__houseview__${name}`;

/** Built-in claude tools an unattended run must never have, even if --tools "" lets one through. */
export const CLAUDE_BUILTINS_DENIED = [
	"Bash",
	"Edit",
	"Write",
	"WebFetch",
	"WebSearch",
] as const;

export const CLAUDE_MAX_TURNS = 30;

/** Offered tools whose group is in `scopes`. */
export function scopeTools(scopes: readonly Scope[]): string[] {
	return TOOL_SPECS.filter((t) => scopes.includes(t.scope)).map((t) => t.name);
}

/** Every main-agent-only tool, registered or placeholder. */
export function mainOnlyTools(): string[] {
	return ALL_TOOL_SPECS.filter((t) => t.mainOnly).map((t) => t.name);
}

export interface ArgsContext {
	/** <workdir>/mcp.json (claude) */
	mcpConfigPath: string;
	/** <workdir>/output-schema.json */
	schemaPath: string;
	/** The output schema as draft-07 JSON, which claude takes inline (codex reads schemaPath) */
	schemaJson: string;
	/** The skill bodies (〔我定〕9) */
	skillText: string;
	workdir: string;
	/** The houseview MCP server (codex takes it as -c overrides) */
	mcp: { command: string; args: string[]; env: Record<string, string> };
	/** codex: the model to name explicitly (it reports none) */
	model?: string;
}

/**
 * `claude -p` for an unattended run (plan 6 F2): no user settings, plugins
 * or MCP servers, no built-in tools, only the scope's houseview tools
 * allowed, every main-only tool and the shell/file/web tools denied, skills
 * appended to the system prompt, output held to the JSON schema.
 */
export function claudeRunArgs(spec: RunSpec, c: ArgsContext): string[] {
	const a = [
		"-p",
		spec.prompt,
		"--output-format",
		"stream-json",
		"--verbose",
		"--setting-sources",
		"",
		"--strict-mcp-config",
		"--mcp-config",
		c.mcpConfigPath,
		"--tools",
		"",
		"--allowedTools",
		scopeTools(spec.scopes).map(claudeTool).join(","),
		"--disallowedTools",
		[...CLAUDE_BUILTINS_DENIED, ...mainOnlyTools().map(claudeTool)].join(","),
		"--permission-mode",
		"dontAsk",
	];
	if (c.skillText) a.push("--append-system-prompt", c.skillText);
	a.push(
		"--json-schema",
		c.schemaJson,
		"--max-turns",
		String(CLAUDE_MAX_TURNS),
		"--max-budget-usd",
		String(spec.budget_usd),
	);
	if (spec.resume_session) a.push("--resume", spec.resume_session);
	if (spec.model) a.push("--model", spec.model);
	return a;
}

/**
 * MCP env codex takes from its own environment (`env_vars`) instead of `-c`: a command line
 * is readable by every local user in /proc/<pid>/cmdline, an environment only by the owner
 * (selfcheck --live, 2026-12-04, saw the token there). codex runs with its shell tool off, so
 * the model cannot print its environment.
 */
export const CODEX_PASSED_ENV = ["HOUSEVIEW_TOKEN"] as const;

/** Options shared by `codex exec` and `codex exec resume` (RUNNER-PROBE.md). */
function codexCommon(spec: RunSpec, c: ArgsContext): string[] {
	const env = Object.entries(c.mcp.env)
		.filter(([k]) => !(CODEX_PASSED_ENV as readonly string[]).includes(k))
		.map(([k, v]) => `${k}=${toml(v)}`)
		.join(",");
	const tools = scopeTools(spec.scopes);
	return [
		"--json",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--ignore-rules",
		"-c",
		`mcp_servers.houseview.command=${toml(c.mcp.command)}`,
		"-c",
		`mcp_servers.houseview.args=[${c.mcp.args.map(toml).join(",")}]`,
		"-c",
		`mcp_servers.houseview.env={${env}}`,
		"-c",
		`mcp_servers.houseview.env_vars=[${CODEX_PASSED_ENV.map(toml).join(",")}]`,
		"-c",
		// the scope's tools only: main-only tools are not even listed
		`mcp_servers.houseview.enabled_tools=[${tools.map(toml).join(",")}]`,
		"-c",
		"mcp_servers.houseview.tool_timeout_sec=360",
		"-c",
		'mcp_servers.houseview.default_tools_approval_mode="approve"',
		"-c",
		'approval_policy="never"',
		"-c",
		'sandbox_mode="read-only"',
		...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
		"-c",
		"skills.include_instructions=false",
		"-c",
		'web_search="disabled"',
		"--output-schema",
		c.schemaPath,
	];
}

/**
 * `codex exec` for an unattended run, the evals' isolation flags (plan 4/5)
 * plus the output schema. codex has no system-prompt flag: the skill text
 * goes in front of the prompt (〔我定〕9). A resume names the session and
 * runs in the spawn cwd (`exec resume` has no -C or --sandbox).
 */
export function codexRunArgs(spec: RunSpec, c: ArgsContext): string[] {
	const prompt = c.skillText
		? `${c.skillText}\n\n---\n\n${spec.prompt}`
		: spec.prompt;
	const model = spec.model ?? c.model;
	const m = model ? ["-m", model] : [];
	if (spec.resume_session)
		return [
			"exec",
			"resume",
			...codexCommon(spec, c),
			...m,
			"--",
			spec.resume_session,
			spec.prompt,
		];
	return [
		"exec",
		"--sandbox",
		"read-only",
		"-C",
		c.workdir,
		...codexCommon(spec, c),
		...m,
		"--",
		prompt,
	];
}
