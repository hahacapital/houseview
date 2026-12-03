import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { harnessEnv, spawnCapture } from "../spawn.js";
import {
	binVersion,
	checkLogin,
	emptyParsed,
	finish,
	jsonLines,
	num,
	type Parsed,
	rec,
	saveRaw,
	spawnFailure,
} from "./common.js";
import type { Harness, HarnessRun, ToolCall, Transcript } from "./types.js";

/**
 * houseview tool names: `mcp__houseview__<tool>` from --mcp-config (what the
 * runs use), `mcp__plugin_houseview_houseview__<tool>` when the plugin's own
 * MCP server is loaded (PROBE.md 计划 5 F2). Both map to the bare tool name.
 */
const PREFIXES = ["mcp__houseview__", "mcp__plugin_houseview_houseview__"];
/** The houseview MCP server's name in init, from --mcp-config or the plugin. */
const SERVERS = ["houseview", "plugin:houseview:houseview"];
const PLUGIN = "houseview";

const prefixOf = (name: string) => PREFIXES.find((p) => name.startsWith(p));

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

/** A list field of init; missing or not an array is itself a problem. */
function listField(
	init: Record<string, unknown>,
	field: string,
	problems: string[],
): unknown[] {
	const v = init[field];
	if (Array.isArray(v)) return v;
	problems.push(`init.${field} missing — cannot verify isolation`);
	return [];
}

const canon = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
};

/** The --plugin-dir plugin as init lists it: `{name, path, source: "<name>@inline"}` (F1). */
const isOurPlugin = (p: Record<string, unknown>, pluginDir: string) =>
	p.name === PLUGIN &&
	typeof p.path === "string" &&
	canon(p.path) === canon(pluginDir) &&
	String(p.source ?? "").endsWith("@inline");

/**
 * Problems with one system/init event that mean the run was not isolated.
 * With the plugin, exactly one non-builtin plugin is allowed (houseview from
 * `pluginDir`) and the `Skill` tool; everything else is as without it.
 */
function isolationProblems(
	init: Record<string, unknown>,
	pluginDir?: string,
): string[] {
	const problems: string[] = [];
	const okServers = pluginDir ? SERVERS : SERVERS.slice(0, 1);
	const others = listField(init, "mcp_servers", problems)
		.map((s) => String(rec(s).name ?? s))
		.filter((n) => !okServers.includes(n));
	if (others.length > 0) {
		problems.push(`extra MCP servers: ${others.join(", ")}`);
	}
	const foreign = listField(init, "plugins", problems)
		.map(rec)
		.filter((p) => p.path !== "builtin")
		.filter((p) => !(pluginDir && isOurPlugin(p, pluginDir)))
		.map((p) => `${String(p.name ?? "?")} (${String(p.path ?? "?")})`);
	if (foreign.length > 0) {
		problems.push(`non-builtin plugins: ${foreign.join(", ")}`);
	}
	const stray = listField(init, "tools", problems)
		.map((t) => (typeof t === "string" ? t : String(rec(t).name ?? "?")))
		.filter((n) => !prefixOf(n) && !(pluginDir && n === "Skill"));
	if (stray.length > 0) {
		problems.push(`non-houseview tools: ${stray.join(", ")}`);
	}
	return problems;
}

/**
 * Problems with one system/init event that mean houseview was not there to
 * use: its server did not connect or exposed no tools, or (with the plugin)
 * the plugin did not load. Not a leak, but the run says nothing about the
 * agent either.
 */
function houseviewProblems(
	init: Record<string, unknown>,
	pluginDir?: string,
): string[] {
	const problems: string[] = [];
	const servers = init.mcp_servers;
	if (Array.isArray(servers)) {
		const hv = servers.map(rec).filter((s) => SERVERS.includes(String(s.name)));
		if (hv.length === 0)
			problems.push("houseview MCP server missing from init");
		else if (!hv.some((s) => s.status === "connected"))
			problems.push(
				`houseview MCP server status "${hv.map((s) => String(s.status)).join(", ")}"`,
			);
	}
	const tools = init.tools;
	if (
		Array.isArray(tools) &&
		!tools.some((t) =>
			prefixOf(typeof t === "string" ? t : String(rec(t).name ?? "")),
		)
	)
		problems.push("no houseview tools in init");
	const plugins = init.plugins;
	if (
		pluginDir &&
		Array.isArray(plugins) &&
		!plugins.map(rec).some((p) => isOurPlugin(p, pluginDir))
	)
		problems.push("houseview plugin missing from init");
	return problems;
}

function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map(rec)
			.filter((c) => c.type === "text" && typeof c.text === "string")
			.map((c) => c.text as string)
			.join("");
	}
	return "";
}

const STATUS: Record<string, Transcript["status"]> = {
	success: "ok",
	error_max_budget_usd: "over_budget",
	error_max_turns: "max_turns",
};

function parse(
	text: string,
	pluginDir?: string,
): { t: Parsed; hasResult: boolean; sticky: boolean } {
	const t = emptyParsed();
	const inits: Record<string, unknown>[] = [];
	let result: Record<string, unknown> | null = null;
	const calls = new Map<string, ToolCall>(); // houseview calls, by tool_use id
	let shell = 0;
	const skills: string[] = [];
	const foreignSkills: string[] = [];

	for (const ev of jsonLines(text)) {
		if (ev.type === "system" && ev.subtype === "init") {
			inits.push(ev);
			if (typeof ev.model === "string") t.model = ev.model;
		} else if (ev.type === "assistant") {
			const msg = rec(ev.message);
			if (typeof msg.model === "string") t.model = msg.model;
			for (const c of Array.isArray(msg.content) ? msg.content : []) {
				const item = rec(c);
				if (item.type !== "tool_use") continue;
				const name = String(item.name ?? "");
				const prefix = prefixOf(name);
				if (prefix) {
					calls.set(String(item.id), {
						name: name.slice(prefix.length),
						args: item.input ?? null,
						result: "",
						isError: true, // until a tool_result says otherwise
					});
				} else if (pluginDir && name === "Skill") {
					// a skill load (F4): houseview's own are fine, any other
					// (Claude Code's built-in skills stay listed) is a leak
					const skill = String(rec(item.input).skill ?? "");
					if (skill.startsWith(`${PLUGIN}:`)) skills.push(skill);
					else foreignSkills.push(skill || "?");
				} else {
					shell++;
				}
			}
		} else if (ev.type === "user") {
			const msg = rec(ev.message);
			for (const c of Array.isArray(msg.content) ? msg.content : []) {
				const item = rec(c);
				if (item.type !== "tool_result") continue;
				const call = calls.get(String(item.tool_use_id));
				if (!call) continue;
				call.result = resultText(item.content);
				call.isError = item.is_error === true;
			}
		} else if (ev.type === "result") {
			result = ev;
		}
		// anything else (rate_limit_event, the plugin's SessionStart
		// hook_started/hook_response, stream noise, ...) is ignored
	}

	t.toolCalls = [...calls.values()];
	t.shellCalls = shell;
	if (pluginDir) t.skills = skills;
	// every init is checked; with no result and no init the run died before
	// starting (e.g. auth), which is an error, not an unverified environment
	const problems = [
		...new Set(inits.flatMap((i) => isolationProblems(i, pluginDir))),
	];
	if (foreignSkills.length > 0)
		problems.push(`non-houseview skills: ${foreignSkills.join(", ")}`);
	if (inits.length === 0 && result) {
		problems.push("no system/init event: isolation cannot be verified");
	}

	if (!result) {
		t.status = "error";
		t.error = "no result event in the claude stream";
	} else {
		const u = rec(result.usage);
		t.tokens = {
			input:
				num(u.input_tokens) +
				num(u.cache_creation_input_tokens) +
				num(u.cache_read_input_tokens),
			output: num(u.output_tokens),
			cachedInput: num(u.cache_read_input_tokens),
		};
		t.costUsd =
			typeof result.total_cost_usd === "number" ? result.total_cost_usd : null;
		const text = typeof result.result === "string" ? result.result : "";
		const subtype = String(result.subtype ?? "");
		if (result.is_error === true) {
			// usage limit / auth / API errors arrive as subtype "success" + is_error
			t.status =
				STATUS[subtype] === "ok" ? "error" : (STATUS[subtype] ?? "error");
			t.error = text || `claude result is_error (subtype "${subtype}")`;
		} else {
			t.answer = text;
			t.status = STATUS[subtype] ?? "error";
			if (t.status === "error") t.error = `claude result subtype "${subtype}"`;
		}
	}

	const missing = [
		...new Set(inits.flatMap((i) => houseviewProblems(i, pluginDir))),
	];
	if (missing.length > 0) {
		t.status = "error";
		t.error = [...missing, t.error].filter(Boolean).join("; ");
	}
	if (problems.length > 0) {
		t.status = "env_leak";
		t.error = problems.join("; ");
	}
	// houseview missing is decided by the stream: no timeout or exit code
	// may turn it into something else (finish)
	return {
		t,
		hasResult: result !== null,
		sticky: missing.length > 0 && problems.length === 0,
	};
}

/**
 * Parses `claude -p --output-format stream-json --verbose` output.
 * tokens.input counts every input token (fresh + cache write + cache read);
 * tokens.cachedInput is the cache-read share of it. `pluginDir`: the run
 * used the plugin from there (isolation then allows it and its skills).
 */
export function parseClaudeStream(
	text: string,
	o: { pluginDir?: string } = {},
): Parsed {
	return parse(text, o.pluginDir).t;
}

/** `claude auth status` prints JSON with `loggedIn` and exits 1 when logged out. */
export function claudeLogin(bin = "claude"): Promise<void> {
	return checkLogin(
		bin,
		["auth", "status"],
		(cap) => {
			if (cap.code !== 0) return false;
			try {
				return (
					(JSON.parse(cap.stdout) as { loggedIn?: unknown }).loggedIn === true
				);
			} catch {
				return false;
			}
		},
		"claude auth login",
	);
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
				const { t, hasResult, sticky } = parse(cap.stdout, r.pluginDir);
				return finish("claude", cap, t, hasResult, sticky);
			} finally {
				rmSync(cfgDir, { recursive: true, force: true });
			}
		},
	};
}
