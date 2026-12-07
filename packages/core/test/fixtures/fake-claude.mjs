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
//   FAKE_SCRIPT     JSON file {"<step>": [round, ...]} for workflow steps: the
//                   step is the "步骤：<id>" line of the prompt, the round
//                   counts runs of that step (state in FAKE_STATE_DIR); a
//                   round is {output, cost?, sleep_ms?, trap_term?, text?}.
//                   trap_term: on SIGTERM print the output anyway, exit 0
//                   (a late answer from a run that was already ended).
//   FAKE_SLEEPS     JSON array of sleeps in ms, one per FAKE_OUTPUTS round
//                   (past the end the last repeats); overrides FAKE_SLEEP_MS
//   FAKE_LATE_RPC   file: a late write (research_append with this run's token,
//                   straight at the daemon socket) records its reply here;
//                   connection failures are retried for 30 s (crash drill)
//   FAKE_LATE_ON    when to make that write: "start" (after
//                   FAKE_LATE_DELAY_MS, then answer as usual) or "term" (on
//                   SIGTERM, then exit 0)
import { spawn } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { join } from "node:path";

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
// Workflow steps: pick this step's next scripted round.
let round = null;
let stepId = null;
let roundNo = 0;
if (process.env.FAKE_SCRIPT) {
	const script = JSON.parse(readFileSync(process.env.FAKE_SCRIPT, "utf8"));
	stepId = /步骤：([a-z_]+)/.exec(flag("-p") ?? "")?.[1] ?? null;
	if (stepId && script[stepId]) {
		const counter = join(process.env.FAKE_STATE_DIR ?? ".", `${stepId}.count`);
		roundNo = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
		writeFileSync(counter, String(roundNo + 1));
		const rounds = script[stepId];
		round = rounds[Math.min(roundNo, rounds.length - 1)];
	}
}
if (process.env.FAKE_CHILD_PID) {
	const c = spawn("sleep", ["60"], { stdio: "ignore" });
	writeFileSync(process.env.FAKE_CHILD_PID, String(c.pid));
}
// Briefs: FAKE_OUTPUTS gives each run (round) its own output.
let perRun;
let perRunSleep;
if (process.env.FAKE_OUTPUTS) {
	const list = JSON.parse(process.env.FAKE_OUTPUTS);
	const f = process.env.FAKE_ROUND_FILE;
	const n = f && existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
	if (f) writeFileSync(f, String(n + 1));
	perRun = list[Math.min(n, list.length - 1)];
	if (process.env.FAKE_SLEEPS) {
		const sleeps = JSON.parse(process.env.FAKE_SLEEPS);
		perRunSleep = sleeps[Math.min(n, sleeps.length - 1)];
	}
}

/** One JSON-RPC request on the daemon socket; rejects if no reply line comes. */
function rpcOnce(sock, req) {
	return new Promise((resolve, reject) => {
		const c = net.createConnection(sock);
		let buf = "";
		c.setEncoding("utf8");
		c.on("connect", () => c.write(`${JSON.stringify(req)}\n`));
		c.on("data", (d) => {
			buf += d;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			c.destroy();
			resolve(JSON.parse(buf.slice(0, nl)));
		});
		c.on("error", reject);
		c.on("close", () => reject(new Error("closed")));
	});
}

/** The crash drill's late write: research_append with this run's (old) token. */
async function lateWrite() {
	const out = process.env.FAKE_LATE_RPC;
	const env = server?.env ?? {};
	const sock = join(env.HOUSEVIEW_HOME ?? ".", "run", "houseviewd.sock");
	const deadline = Date.now() + 30_000;
	let reply = { timeout: true };
	while (Date.now() < deadline) {
		try {
			reply = await rpcOnce(sock, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools.call",
				params: {
					token: env.HOUSEVIEW_TOKEN,
					name: "research_append",
					arguments: { text: "迟到的写入" },
				},
			});
			break;
		} catch {
			await new Promise((r) => setTimeout(r, 200));
		}
	}
	writeFileSync(out, JSON.stringify(reply));
}
if (process.env.FAKE_LATE_RPC && process.env.FAKE_LATE_ON === "term")
	process.on("SIGTERM", () => {
		void lateWrite().finally(() => process.exit(0));
	});
if (process.env.FAKE_LATE_RPC && process.env.FAKE_LATE_ON === "start") {
	await new Promise((r) =>
		setTimeout(r, Number(process.env.FAKE_LATE_DELAY_MS ?? 0)),
	);
	await lateWrite();
}
const mode = perRun === "fail" ? "fail" : (process.env.FAKE_MODE ?? "");
if (mode === "fail") {
	process.stderr.write("fake claude: boom\n");
	process.exit(1);
}
if (process.env.FAKE_SECRET) {
	process.stderr.write(`stderr ${process.env.FAKE_SECRET}\n`);
}
const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
const model = flag("--model") ?? "fake-model";
const session =
	flag("--resume") ??
	(round
		? `sess-${stepId}-${roundNo + 1}`
		: "11111111-1111-1111-1111-111111111111");
let answered = false;
if (round?.trap_term)
	process.on("SIGTERM", () => {
		if (answered) return;
		answered = true;
		finish();
		process.exit(0);
	});
const sleep = Number(
	round?.sleep_ms ?? perRunSleep ?? process.env.FAKE_SLEEP_MS ?? 0,
);
if (sleep > 0) await new Promise((r) => setTimeout(r, sleep));
const allowed = (flag("--allowedTools") ?? "").split(",").filter(Boolean);
// Real claude with --json-schema lists its built-in StructuredOutput tool and returns the
// output through it (selfcheck --live, 2026-12-04).
const structured = flag("--json-schema") !== undefined;
emit({
	type: "system",
	subtype: "init",
	cwd: process.cwd(),
	session_id: session,
	tools: structured ? ["StructuredOutput", ...allowed] : allowed,
	mcp_servers: [{ name: "houseview", status: "connected", source: "dynamic" }],
	model,
	permissionMode: "dontAsk",
	plugins: [],
	apiKeySource: "none",
});
function finish() {
	const output = round
		? round.output
		: mode === "bad_output"
			? { headline: "" }
			: perRun !== undefined
				? perRun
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
	if (round?.text)
		emit({
			type: "assistant",
			session_id: session,
			message: {
				model,
				role: "assistant",
				content: [{ type: "text", text: round.text }],
			},
		});
	emit({
		type: "assistant",
		session_id: session,
		message: { model, role: "assistant", content: [{ type: "text", text }] },
	});
	if (structured) {
		emit({
			type: "assistant",
			session_id: session,
			message: {
				model,
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "toolu_so",
						name: "StructuredOutput",
						input: output,
					},
				],
			},
		});
		emit({
			type: "user",
			session_id: session,
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "toolu_so",
						content: "Structured output provided successfully",
					},
				],
			},
		});
	}
	emit({
		type: "result",
		subtype: "success",
		is_error: false,
		num_turns: 2,
		duration_ms: 10,
		session_id: session,
		total_cost_usd: Number(round?.cost ?? process.env.FAKE_COST ?? 0.0123),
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
}
if (!answered) {
	answered = true;
	finish();
}
// stdout to a pipe is asynchronous: exit once a large output has been written.
process.stdout.write("", () => process.exit(0));
