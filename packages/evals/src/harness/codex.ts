import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { repoRoot } from "../paths.js";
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

export interface PriceTable {
	[model: string]: {
		input_per_mtok: number;
		cached_input_per_mtok: number;
		output_per_mtok: number;
	};
}

const zPrice = z.strictObject({
	input_per_mtok: z.number().nonnegative(),
	cached_input_per_mtok: z.number().nonnegative(),
	output_per_mtok: z.number().nonnegative(),
});
const zPrices = z.strictObject({
	default_model: z.string().min(1),
	codex: z.record(z.string(), zPrice),
});

export function loadPrices(file: string): {
	default_model: string;
	codex: PriceTable;
} {
	const r = zPrices.safeParse(parseYaml(readFileSync(file, "utf8")));
	if (!r.success) {
		const issues = r.error.issues
			.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
			.join("; ");
		throw new Error(`${file}: ${issues}`);
	}
	return r.data;
}

/** A TOML basic string; JSON string escapes are valid TOML escapes. */
const toml = (s: string) => JSON.stringify(s);

/**
 * Turns off everything besides houseview that reaches outside the case
 * (PROBE.md). Features go through --disable, which rejects an unknown name;
 * `-c features.<typo>=false` would be silently ignored. `shell_tool` removes
 * exec_command/write_stdin and `view_image` the local image reader, so the
 * agent has no way to read the real file system (`codex debug prompt-input`).
 */
const DISABLED_FEATURES = [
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
const ISOLATION_CONFIG = [
	"skills.include_instructions=false",
	'web_search="disabled"',
];

/** Flag set verified against codex in PROBE.md, in order. */
export function codexArgs(r: HarnessRun): string[] {
	const a = [
		"exec",
		"--json",
		"--ephemeral",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--sandbox",
		"read-only",
		"-C",
		r.workdir,
		"-c",
		`mcp_servers.houseview.command=${toml(r.shim.command)}`,
		"-c",
		`mcp_servers.houseview.args=[${r.shim.args.map(toml).join(",")}]`,
		"-c",
		`mcp_servers.houseview.env={HOUSEVIEW_HOME=${toml(r.caseHome)}}`,
		"-c",
		"mcp_servers.houseview.tool_timeout_sec=360",
		"-c",
		'mcp_servers.houseview.default_tools_approval_mode="approve"',
		"-c",
		'approval_policy="never"',
		// --ignore-user-config leaves account apps (codex_apps MCP), plugins,
		// hooks, user skills and web search on (smoke run, 2026-12-02)
		...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
		...ISOLATION_CONFIG.flatMap((kv) => ["-c", kv]),
	];
	if (r.model) a.push("-m", r.model);
	a.push("--", r.prompt);
	return a;
}

/**
 * Item types that are a tool use other than a houseview MCP call. Each one
 * invalidates the run: a shell or patch reaches the real file system and
 * environment, a web search the live web, both outside the frozen snapshot.
 */
const SHELL_ITEMS = new Set(["command_execution", "file_change", "web_search"]);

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

function parse(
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
			if (SHELL_ITEMS.has(String(item.type))) leaked.add(String(item.type));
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
		} else if (SHELL_ITEMS.has(String(item.type))) {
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
	return parse(text, prices, model).t;
}

/** Price table shipped with the repo (not per evals dir: it describes codex). */
export function defaultPricesFile(): string {
	return join(repoRoot(), "evals", "prices.yaml");
}

export function codexHarness(
	bin = "codex",
	pricesFile = defaultPricesFile(),
): Harness {
	return {
		name: "codex",
		version: () => binVersion(bin),
		async preflight(model?: string): Promise<void> {
			// a model without a price has no cost estimate, so no budget either
			const prices = loadPrices(pricesFile);
			const m = model ?? prices.default_model;
			if (!prices.codex[m]) {
				throw new Error(
					`codex 模型 ${m} 不在 ${pricesFile} 的价格表里：花费没法估算，预算也就管不住；先把它的价格加进 prices.yaml`,
				);
			}
			// `codex login status` exits 1 with "Not logged in"
			await checkLogin(
				bin,
				["login", "status"],
				(cap) => cap.code === 0,
				"codex login",
			);
		},
		async run(r: HarnessRun): Promise<Transcript> {
			let prices: ReturnType<typeof loadPrices>;
			try {
				prices = loadPrices(pricesFile);
			} catch (e) {
				return {
					harness: "codex",
					...emptyParsed(),
					error: `cannot load prices: ${(e as Error).message}`,
				};
			}
			// codex never reports its model, so always name one explicitly
			const model = r.model ?? prices.default_model;
			let cap: Awaited<ReturnType<typeof spawnCapture>>;
			try {
				cap = await spawnCapture(bin, codexArgs({ ...r, model }), {
					cwd: r.workdir,
					env: harnessEnv(process.env, r.caseHome, r.passEnv),
					timeoutMs: r.timeoutMs,
					signal: r.signal,
				});
			} catch (e) {
				return spawnFailure("codex", e);
			}
			saveRaw(r.rawOut, cap.stdout);
			const { t, hasResult } = parse(cap.stdout, prices.codex, model);
			// codex has no spend cap of its own
			if (t.status === "ok" && t.costUsd !== null && t.costUsd > r.budgetUsd) {
				t.status = "over_budget";
				t.error = `estimated cost $${t.costUsd.toFixed(4)} > budget $${r.budgetUsd}`;
			}
			return finish("codex", cap, t, hasResult);
		},
	};
}
