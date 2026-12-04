import {
	checkLogin,
	emptyParsed,
	jsonLines,
	num,
	type Parsed,
	rec,
} from "./common.js";
import type { PriceTable } from "./prices.js";
import type { ToolCall } from "./types.js";

/** A TOML basic string; JSON string escapes are valid TOML escapes. */
export const toml = (s: string) => JSON.stringify(s);

/**
 * Turns off everything besides houseview that reaches outside the case
 * (PROBE.md). Features go through --disable, which rejects an unknown name;
 * `-c features.<typo>=false` would be silently ignored. `shell_tool` removes
 * exec_command/write_stdin and `view_image` the local image reader, so the
 * agent has no way to read the real file system (`codex debug prompt-input`).
 */
export const DISABLED_FEATURES: readonly string[] = [
	"apps",
	"plugins",
	"remote_plugin",
	"hooks",
	"tool_suggest",
	"skill_search",
	"browser_use",
	"computer_use",
	"shell_tool",
	"view_image",
];
/**
 * Item types that are a tool use other than a houseview MCP call. Each one
 * invalidates the run: a shell or patch reaches the real file system and
 * environment, a web search the live web, both outside the frozen snapshot.
 */
const SHELL_ITEMS = new Set(["command_execution", "file_change", "web_search"]);
/**
 * Item types that are not a tool use. Any type not listed here, nor an
 * `mcp_tool_call` to houseview, is a leak too (fail closed): codex keeps
 * adding item types (collab_tool_call, ...) that reach outside the case.
 */
const QUIET_ITEMS = new Set([
	"agent_message",
	"reasoning",
	"todo_list",
	"error",
]);

function mcpCall(item: Record<string, unknown>): ToolCall {
	const res = rec(item.result);
	const text = (Array.isArray(res.content) ? res.content : [])
		.map(rec)
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text as string)
		.join("");
	const errMsg =
		item.error === null || item.error === undefined
			? ""
			: String(rec(item.error).message ?? JSON.stringify(item.error));
	return {
		name: String(item.tool ?? ""),
		args: item.arguments ?? null,
		result: text || errMsg,
		isError:
			item.status === "failed" ||
			errMsg !== "" ||
			res.is_error === true ||
			res.isError === true,
	};
}

/** parseCodexEvents plus whether any turn completed (for `finish`). */
export function parseCodex(
	text: string,
	prices: PriceTable,
	model: string,
): { t: Parsed; hasResult: boolean } {
	const t = emptyParsed();
	t.model = model;
	// items arrive as item.started then item.completed with the same id;
	// keep the latest state of each, in first-seen order
	const items = new Map<string, Record<string, unknown>>();
	let answer = "";
	let turns = 0;
	const errors: string[] = [];
	let failed = false;
	let input = 0;
	let cached = 0;
	let output = 0;
	// foreign MCP servers and web searches, from any state of any item (fail closed)
	const leaked = new Set<string>();

	for (const ev of jsonLines(text)) {
		if (ev.type === "item.started" || ev.type === "item.completed") {
			const item = rec(ev.item);
			const id = String(item.id ?? `anon-${items.size}`);
			items.set(id, item);
			if (item.type === "mcp_tool_call" && item.server !== "houseview") {
				leaked.add(`${String(item.server)}.${String(item.tool)}`);
			}
			const type = String(item.type);
			if (SHELL_ITEMS.has(type)) leaked.add(type);
			else if (type !== "mcp_tool_call" && !QUIET_ITEMS.has(type))
				leaked.add(`unknown item type ${type}`);
			if (
				ev.type === "item.completed" &&
				item.type === "agent_message" &&
				typeof item.text === "string"
			) {
				answer = item.text;
			}
		} else if (ev.type === "turn.completed") {
			turns++;
			const u = rec(ev.usage);
			input += num(u.input_tokens);
			cached += num(u.cached_input_tokens);
			output += num(u.output_tokens);
		} else if (ev.type === "turn.failed") {
			failed = true;
			errors.push(String(rec(ev.error).message ?? "turn failed"));
		} else if (ev.type === "error") {
			errors.push(String(ev.message ?? "error"));
		}
	}

	for (const item of items.values()) {
		if (item.type === "mcp_tool_call") {
			if (item.server === "houseview") t.toolCalls.push(mcpCall(item));
			else t.shellCalls++;
		} else if (!QUIET_ITEMS.has(String(item.type))) {
			t.shellCalls++;
		}
	}

	t.answer = answer;
	t.tokens = { input, output, cachedInput: cached };
	const p = prices[model];
	t.costUsd = p
		? ((input - cached) * p.input_per_mtok +
				cached * p.cached_input_per_mtok +
				output * p.output_per_mtok) /
			1e6
		: null;

	const hasResult = turns > 0;
	if (failed || !hasResult) {
		t.status = "error";
		t.error =
			errors.join("; ") || "no turn.completed event in the codex stream";
	} else {
		t.status = "ok";
	}
	if (leaked.size > 0) {
		t.status = "env_leak";
		t.error = `calls outside houseview: ${[...leaked].join(", ")}`;
	}
	return { t, hasResult };
}

/**
 * Parses `codex exec --json` events. codex never reports its model or cost:
 * `model` is what we passed with -m, and costUsd is estimated from `prices`
 * (null for a model not in the table). tokens.input includes the cached
 * share (OpenAI usage semantics); output_tokens already includes reasoning.
 */
export function parseCodexEvents(
	text: string,
	prices: PriceTable,
	model: string,
): Parsed {
	return parseCodex(text, prices, model).t;
}

/** `codex login status` exits 1 with "Not logged in". */
export function codexLogin(bin = "codex"): Promise<void> {
	return checkLogin(
		bin,
		["login", "status"],
		(cap) => cap.code === 0,
		"codex login",
	);
}
