#!/usr/bin/env node
// Stand-in for `codex exec --json ... -c mcp_servers.houseview.* ... -- <prompt>`.
// Really starts the houseview shim named by the -c overrides over MCP stdio,
// calls one tool and prints a codex-events.jsonl-shaped event stream whose
// answer cites the first {value, ref} of the tool result.
//   FAKE_TOOL        tool to call (default portfolio_get)
//   FAKE_MODE        hang | fail | leak (an extra MCP call on another server)
//   FAKE_MODE_MATCH  apply FAKE_MODE only when the prompt contains this text
//   FAKE_EXTRA_SKILL a user skill `debug prompt-input` lists besides the workdir's
//   FAKE_MARKER      file that gets one JSON line {kind, args, env, cwd, agentSkills} per invocation
// `login status` always reports logged in. `debug prompt-input` prints a
// skills block like codex's (PROBE.md 计划 5 F7): the skills in
// <cwd>/.agents/skills unless skills.include_instructions=false.
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const args = process.argv.slice(2);
if (args[0] === "login" && args[1] === "status") {
	console.log("Logged in using ChatGPT"); // login preflight
	process.exit(0);
}
const isVersion = args[0] === "--version" || args[0] === "version";
const isPromptInput = args[0] === "debug" && args[1] === "prompt-input";
const skillsDir = join(process.cwd(), ".agents", "skills");
const agentSkills = existsSync(skillsDir)
	? readdirSync(skillsDir).sort()
	: undefined;
if (process.env.FAKE_MARKER) {
	appendFileSync(
		process.env.FAKE_MARKER,
		`${JSON.stringify({
			kind: isVersion ? "version" : isPromptInput ? "prompt-input" : "run",
			args,
			env: process.env,
			cwd: process.cwd(),
			...(agentSkills ? { agentSkills } : {}),
			...(existsSync("AGENTS.md")
				? { agentsMd: readFileSync("AGENTS.md", "utf8") }
				: {}),
		})}\n`,
	);
}
if (isVersion) {
	console.log("fake 1.0");
	process.exit(0);
}
if (isPromptInput) {
	const blocks = [];
	if (!args.includes("skills.include_instructions=false")) {
		const lines = [
			"<skills_instructions>",
			"## Skills",
			"### Skill roots",
			`- \`r0\` = \`${skillsDir}\``,
			"- `r1` = `/home/me/.agents/skills`",
			"### Available skills",
		];
		for (const n of agentSkills ?? [])
			lines.push(`- ${n}: 说明 (file: r0/${n}/SKILL.md)`);
		if (process.env.FAKE_EXTRA_SKILL)
			lines.push(
				`- ${process.env.FAKE_EXTRA_SKILL}: 说明 (file: r1/${process.env.FAKE_EXTRA_SKILL}/SKILL.md)`,
			);
		lines.push("</skills_instructions>");
		blocks.push({
			type: "message",
			role: "developer",
			content: [{ type: "input_text", text: lines.join("\n") }],
		});
	}
	console.log(JSON.stringify(blocks));
	process.exit(0);
}

// -c key=value overrides; values are TOML (JSON-compatible for what we pass)
const overrides = {};
for (let i = 0; i < args.length; i++) {
	if (args[i] !== "-c") continue;
	const kv = args[i + 1];
	const eq = kv.indexOf("=");
	overrides[kv.slice(0, eq)] = kv.slice(eq + 1);
}
const P = "mcp_servers.houseview.";
const command = JSON.parse(overrides[`${P}command`]);
const shimArgs = JSON.parse(overrides[`${P}args`]);
const env = {};
for (const m of (overrides[`${P}env`] ?? "").matchAll(
	/(\w+)=("(?:[^"\\]|\\.)*")/g,
)) {
	env[m[1]] = JSON.parse(m[2]);
}
const dashes = args.indexOf("--");
const prompt = dashes >= 0 ? args.slice(dashes + 1).join(" ") : "";
const match = process.env.FAKE_MODE_MATCH;
const mode =
	!match || prompt.includes(match) ? (process.env.FAKE_MODE ?? "") : "";
if (mode === "fail") {
	process.stderr.write("fake codex: boom\n");
	process.exit(1);
}

const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
emit({
	type: "thread.started",
	thread_id: "00000000-0000-0000-0000-000000000000",
});
emit({ type: "turn.started" });

const client = new Client({ name: "fake-codex", version: "1.0.0" });
await client.connect(
	new StdioClientTransport({
		command,
		args: shimArgs,
		env: { ...process.env, ...env },
		stderr: "ignore",
	}),
);
await client.listTools();

const tool = process.env.FAKE_TOOL || "portfolio_get";
const item = {
	id: "item_1",
	type: "mcp_tool_call",
	server: "houseview",
	tool,
	arguments: {},
	result: null,
	error: null,
	status: "in_progress",
};
emit({ type: "item.started", item });
const r = await client.callTool({ name: tool, arguments: {} });
const text = r.content.find((c) => c.type === "text")?.text ?? "";
emit({
	type: "item.completed",
	item: {
		...item,
		result: r.isError
			? null
			: { content: r.content, structured_content: r.structuredContent ?? null },
		error: r.isError ? { message: text } : null,
		status: r.isError ? "failed" : "completed",
	},
});
if (mode === "leak") {
	emit({
		type: "item.completed",
		item: {
			...item,
			id: "item_2",
			server: "leaky",
			tool: "read",
			status: "completed",
		},
	});
}
if (mode === "hang") setInterval(() => {}, 1000);
else {
	emit({
		type: "item.completed",
		item: { id: "item_3", type: "agent_message", text: answerFor(text) },
	});
	emit({
		type: "turn.completed",
		usage: {
			input_tokens: 1000,
			cached_input_tokens: 200,
			cache_write_input_tokens: 0,
			output_tokens: 50,
			reasoning_output_tokens: 0,
		},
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
