import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const PREFIX = "mcp__houseview__";

/** Flag set verified against claude in PROBE.md, in order. */
export function claudeArgs(r: HarnessRun, mcpConfigPath: string): string[] {
	const a = [
		"-p",
		r.prompt,
		"--output-format",
		"stream-json",
		"--verbose",
		"--setting-sources",
		"",
		"--strict-mcp-config",
		"--mcp-config",
		mcpConfigPath,
		"--tools",
		"",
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
	if (r.model) a.push("--model", r.model);
	return a;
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

/** Problems with one system/init event that mean the run was not isolated. */
function isolationProblems(init: Record<string, unknown>): string[] {
	const problems: string[] = [];
	const others = listField(init, "mcp_servers", problems)
		.map((s) => String(rec(s).name ?? s))
		.filter((n) => n !== "houseview");
	if (others.length > 0) {
		problems.push(`extra MCP servers: ${others.join(", ")}`);
	}
	const foreign = listField(init, "plugins", problems)
		.map(rec)
		.filter((p) => p.path !== "builtin")
		.map((p) => `${String(p.name ?? "?")} (${String(p.path ?? "?")})`);
	if (foreign.length > 0) {
		problems.push(`non-builtin plugins: ${foreign.join(", ")}`);
	}
	const stray = listField(init, "tools", problems)
		.map((t) => (typeof t === "string" ? t : String(rec(t).name ?? "?")))
		.filter((n) => !n.startsWith(PREFIX));
	if (stray.length > 0) {
		problems.push(`non-houseview tools: ${stray.join(", ")}`);
	}
	return problems;
}

/**
 * Problems with one system/init event that mean houseview was not there to
 * use: its server did not connect or exposed no tools. Not a leak, but the
 * run says nothing about the agent either.
 */
function houseviewProblems(init: Record<string, unknown>): string[] {
	const problems: string[] = [];
	const servers = init.mcp_servers;
	if (Array.isArray(servers)) {
		const hv = servers.map(rec).find((s) => s.name === "houseview");
		if (!hv) problems.push("houseview MCP server missing from init");
		else if (hv.status !== "connected")
			problems.push(`houseview MCP server status "${String(hv.status)}"`);
	}
	const tools = init.tools;
	if (
		Array.isArray(tools) &&
		!tools.some((t) =>
			(typeof t === "string" ? t : String(rec(t).name ?? "")).startsWith(
				PREFIX,
			),
		)
	)
		problems.push("no houseview tools in init");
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

function parse(text: string): { t: Parsed; hasResult: boolean } {
	const t = emptyParsed();
	const inits: Record<string, unknown>[] = [];
	let result: Record<string, unknown> | null = null;
	const calls = new Map<string, ToolCall>(); // houseview calls, by tool_use id
	let shell = 0;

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
				if (name.startsWith(PREFIX)) {
					calls.set(String(item.id), {
						name: name.slice(PREFIX.length),
						args: item.input ?? null,
						result: "",
						isError: true, // until a tool_result says otherwise
					});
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
		// anything else (rate_limit_event, stream noise, ...) is ignored
	}

	t.toolCalls = [...calls.values()];
	t.shellCalls = shell;
	// every init is checked; with no result and no init the run died before
	// starting (e.g. auth), which is an error, not an unverified environment
	const problems = [...new Set(inits.flatMap(isolationProblems))];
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

	const missing = [...new Set(inits.flatMap(houseviewProblems))];
	if (missing.length > 0) {
		t.status = "error";
		t.error = [...missing, t.error].filter(Boolean).join("; ");
	}
	if (problems.length > 0) {
		t.status = "env_leak";
		t.error = problems.join("; ");
	}
	return { t, hasResult: result !== null };
}

/**
 * Parses `claude -p --output-format stream-json --verbose` output.
 * tokens.input counts every input token (fresh + cache write + cache read);
 * tokens.cachedInput is the cache-read share of it.
 */
export function parseClaudeStream(text: string): Parsed {
	return parse(text).t;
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
					cap = await spawnCapture(bin, claudeArgs(r, cfg), {
						cwd: r.workdir,
						env: harnessEnv(process.env, r.caseHome, r.passEnv),
						timeoutMs: r.timeoutMs,
						signal: r.signal,
					});
				} catch (e) {
					return spawnFailure("claude", e);
				}
				saveRaw(r.rawOut, cap.stdout);
				const { t, hasResult } = parse(cap.stdout);
				return finish("claude", cap, t, hasResult);
			} finally {
				rmSync(cfgDir, { recursive: true, force: true });
			}
		},
	};
}
