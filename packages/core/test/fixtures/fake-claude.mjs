#!/usr/bin/env node
// Stand-in for an unattended `claude -p ... --output-format stream-json`
// (adapted from packages/evals/test/fixtures/fake-claude.mjs). It does not
// start the MCP server: it prints a stream shaped like the real one (PROBE.md)
// whose result carries `structured_output`, as with --json-schema.
//   FAKE_MARKER     file that gets one JSON line {args, env, cwd, mcp} per run
//   FAKE_SLEEP_MS   wait this long before answering
//   FAKE_CHILD_PID  start a `sleep` grandchild in the same group, write its pid here
//   FAKE_MODE       fail (exit 1) | bad_output (output misses the schema)
//   FAKE_OUTPUT     structured output as JSON (default: a valid brief)
//   FAKE_SECRET     printed on stdout and stderr (redaction tests)
//   FAKE_COST       total_cost_usd (default 0.0123)
//   FAKE_OUTPUTS    JSON array, one entry per run (round), counted in FAKE_ROUND_FILE:
//                   an output object, or "fail" (exit 1) for that round; past the
//                   end the last entry repeats
//   FAKE_ROUND_FILE run counter for FAKE_OUTPUTS
import { spawn } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";

const args = process.argv.slice(2);
const flag = (name) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : undefined;
};
const mcpPath = flag("--mcp-config");
const server = mcpPath
	? JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.houseview
	: null;
if (process.env.FAKE_MARKER)
	appendFileSync(
		process.env.FAKE_MARKER,
		`${JSON.stringify({ args, env: process.env, cwd: process.cwd(), mcp: server })}\n`,
	);
if (process.env.FAKE_CHILD_PID) {
	const c = spawn("sleep", ["60"], { stdio: "ignore" });
	writeFileSync(process.env.FAKE_CHILD_PID, String(c.pid));
}
let round;
if (process.env.FAKE_OUTPUTS) {
	const list = JSON.parse(process.env.FAKE_OUTPUTS);
	const f = process.env.FAKE_ROUND_FILE;
	const n = f && existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
	if (f) writeFileSync(f, String(n + 1));
	round = list[Math.min(n, list.length - 1)];
}
const mode = round === "fail" ? "fail" : (process.env.FAKE_MODE ?? "");
if (mode === "fail") {
	process.stderr.write("fake claude: boom\n");
	process.exit(1);
}
if (process.env.FAKE_SECRET) {
	process.stderr.write(`stderr ${process.env.FAKE_SECRET}\n`);
}
const sleep = Number(process.env.FAKE_SLEEP_MS ?? 0);
if (sleep > 0) await new Promise((r) => setTimeout(r, sleep));

const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
const model = flag("--model") ?? "fake-model";
const session = flag("--resume") ?? "11111111-1111-1111-1111-111111111111";
const allowed = (flag("--allowedTools") ?? "").split(",").filter(Boolean);
emit({
	type: "system",
	subtype: "init",
	cwd: process.cwd(),
	session_id: session,
	tools: allowed,
	mcp_servers: [{ name: "houseview", status: "connected", source: "dynamic" }],
	model,
	permissionMode: "dontAsk",
	plugins: [],
	apiKeySource: "none",
});
const output =
	mode === "bad_output"
		? { headline: "" }
		: round !== undefined
			? round
			: process.env.FAKE_OUTPUT
				? JSON.parse(process.env.FAKE_OUTPUT)
				: {
						headline: "今天没有大事",
						items: [
							{
								title: "持仓平稳",
								body: process.env.FAKE_SECRET
									? `密钥 ${process.env.FAKE_SECRET}`
									: "没有需要关注的变化。",
								importance: 2,
								claims: [],
							},
						],
					};
const text = JSON.stringify(output);
emit({
	type: "assistant",
	session_id: session,
	message: { model, role: "assistant", content: [{ type: "text", text }] },
});
emit({
	type: "result",
	subtype: "success",
	is_error: false,
	num_turns: 2,
	duration_ms: 10,
	session_id: session,
	total_cost_usd: Number(process.env.FAKE_COST ?? 0.0123),
	usage: {
		input_tokens: 100,
		cache_creation_input_tokens: 10,
		cache_read_input_tokens: 5,
		output_tokens: 20,
	},
	permission_denials: [],
	result: text,
	structured_output: output,
});
process.exit(0);
