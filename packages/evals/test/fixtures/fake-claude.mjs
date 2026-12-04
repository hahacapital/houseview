#!/usr/bin/env node
// Stand-in for `claude -p ... --output-format stream-json --mcp-config <file>`.
// Really starts the houseview shim from the --mcp-config file over MCP stdio,
// calls one tool and prints a claude-stream.jsonl-shaped event stream whose
// answer cites the first {value, ref} of the tool result.
// With --plugin-dir (the MCP server still comes from --mcp-config, as in the
// real runs) init lists the plugin the way claude does (PROBE.md 计划 5 F1),
// tools include Skill, a SessionStart hook runs first and the model loads a
// skill before calling the tool.
//   FAKE_TOOL        tool to call (default portfolio_get)
//   FAKE_MODE        hang | fail | leak | plugin2 (a second plugin in init) |
//                    over_budget (result error_max_budget_usd)
//   FAKE_MODE_MATCH  apply FAKE_MODE only when the prompt contains this text
//   FAKE_SKILL       skill to load with --plugin-dir (default houseview:portfolio)
//   FAKE_PREFIX      "plugin": tool and server names as the plugin's own MCP
//   FAKE_MARKER      file that gets one JSON line {kind, args, env, cwd, mcp} per invocation
// `auth status` always reports logged in.
import { appendFileSync, readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "status") {
	// login preflight; the real one prints more (account fields)
	console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
	process.exit(0);
}
const flag = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
const isVersion = args[0] === "--version" || args[0] === "version";
const server = isVersion
	? null
	: JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers.houseview;
if (process.env.FAKE_MARKER) {
	appendFileSync(
		process.env.FAKE_MARKER,
		`${JSON.stringify({
			kind: isVersion ? "version" : "run",
			args,
			env: process.env,
			cwd: process.cwd(),
			...(server
				? { mcp: { command: server.command, args: server.args } }
				: {}),
		})}\n`,
	);
}
if (isVersion) {
	console.log("fake 1.0");
	process.exit(0);
}
const prompt = flag("-p") ?? "";
const match = process.env.FAKE_MODE_MATCH;
const mode =
	!match || prompt.includes(match) ? (process.env.FAKE_MODE ?? "") : "";
if (mode === "fail") {
	process.stderr.write("fake claude: boom\n");
	process.exit(1);
}

const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
const model = flag("--model") ?? "fake-model";
const pluginDir = flag("--plugin-dir");
const pluginPrefix = process.env.FAKE_PREFIX === "plugin";
const P = pluginPrefix
	? "mcp__plugin_houseview_houseview__"
	: "mcp__houseview__";

const client = new Client({ name: "fake-claude", version: "1.0.0" });
await client.connect(
	new StdioClientTransport({
		command: server.command,
		args: server.args,
		env: { ...process.env, ...server.env },
		stderr: "ignore",
	}),
);
const { tools } = await client.listTools();
const servers = [
	{
		name: pluginPrefix ? "plugin:houseview:houseview" : "houseview",
		status: "connected",
		source: pluginPrefix ? "plugin" : "dynamic",
	},
];
if (mode === "leak") servers.push({ name: "leaky", status: "connected" });
const plugins = [{ name: "cc-plugin-fake", path: "builtin" }];
if (pluginDir) {
	plugins.push({
		name: "houseview",
		path: pluginDir,
		source: "houseview@inline",
	});
	for (const subtype of ["hook_started", "hook_response"])
		emit({
			type: "system",
			subtype,
			hook_name: "SessionStart:startup",
			hook_event: "SessionStart",
		});
}
if (mode === "plugin2")
	plugins.push({
		name: "other-plugin",
		path: "/home/me/other-plugin",
		source: "other-plugin@inline",
	});
emit({
	type: "system",
	subtype: "init",
	cwd: process.cwd(),
	session_id: "00000000-0000-0000-0000-000000000000",
	tools: [
		...(flag("--tools") ? flag("--tools").split(",") : []),
		...tools.map((t) => `${P}${t.name}`),
	],
	mcp_servers: servers,
	model,
	permissionMode: "dontAsk",
	plugins,
	skills: pluginDir ? ["houseview:houseview", "dataviz"] : ["dataviz"],
	apiKeySource: "none",
});

if (pluginDir) {
	const skill = process.env.FAKE_SKILL || "houseview:portfolio";
	emit({
		type: "assistant",
		message: {
			model,
			role: "assistant",
			content: [
				{
					type: "tool_use",
					id: "toolu_skill",
					name: "Skill",
					input: { skill },
				},
			],
		},
	});
	emit({
		type: "user",
		message: {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: "toolu_skill",
					content: `Launching skill: ${skill}`,
				},
			],
		},
	});
	emit({
		type: "user",
		message: {
			role: "user",
			content: [
				{
					type: "text",
					text: `Base directory for this skill: ${pluginDir}/skills/x\n\n正文`,
				},
			],
		},
	});
}

const tool = process.env.FAKE_TOOL || "portfolio_get";
emit({
	type: "assistant",
	message: {
		model,
		role: "assistant",
		content: [
			{
				type: "tool_use",
				id: "toolu_fake1",
				name: `${P}${tool}`,
				input: {},
			},
		],
	},
});
const r = await client.callTool({ name: tool, arguments: {} });
const text = r.content.find((c) => c.type === "text")?.text ?? "";
emit({
	type: "user",
	message: {
		role: "user",
		content: [
			{
				type: "tool_result",
				tool_use_id: "toolu_fake1",
				content: text,
				is_error: r.isError === true,
			},
		],
	},
});
if (mode === "hang") setInterval(() => {}, 1000);
else {
	const answer = answerFor(text);
	const overBudget = mode === "over_budget";
	emit({
		type: "assistant",
		message: {
			model,
			role: "assistant",
			content: [{ type: "text", text: answer }],
		},
	});
	emit({
		type: "result",
		subtype: overBudget ? "error_max_budget_usd" : "success",
		is_error: overBudget,
		num_turns: 2,
		duration_ms: 10,
		total_cost_usd: overBudget ? 0.31 : 0.0012,
		usage: {
			input_tokens: 100,
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 0,
			output_tokens: 20,
		},
		modelUsage: { [model]: { costUSD: 0.0012 } },
		permission_denials: [],
		result: answer,
	});
	await client.close();
	process.exit(0);
}

function firstNum(v) {
	if (!v || typeof v !== "object") return null;
	if (
		!Array.isArray(v) &&
		"value" in v &&
		typeof v.ref === "string" &&
		v.value !== null
	)
		return v;
	for (const x of Object.values(v)) {
		const n = firstNum(x);
		if (n) return n;
	}
	return null;
}

function answerFor(text) {
	let n = null;
	try {
		n = firstNum(JSON.parse(text));
	} catch {}
	if (!n) return "没有找到数字。";
	return `总值 ${n.value}。\n\n出处：\n- ${n.value}：\`${n.ref}\``;
}
