#!/usr/bin/env node
// Stand-in for an unattended `codex exec --json ... --output-schema <file>`
// (adapted from packages/evals/test/fixtures/fake-codex.mjs). It does not
// start the MCP server: it prints events shaped like the real ones (PROBE.md),
// the final agent_message being the JSON answer --output-schema asks for.
//   FAKE_MARKER     file that gets one JSON line {args, env, cwd} per run
//   FAKE_SLEEP_MS   wait this long before answering
//   FAKE_MODE       tokens (turn.completed of 1000 tokens every 20 ms, forever) |
//                   bad_output | fail
//   FAKE_OUTPUT     the answer as JSON (default: a valid brief)
//   FAKE_OUTPUTS    JSON array, one answer per run (round), counted in
//                   FAKE_ROUND_FILE; "fail" exits 1 for that round; past the
//                   end the last entry repeats
//   FAKE_ROUND_FILE run counter for FAKE_OUTPUTS
import {
	appendFileSync,
	existsSync,
	readFileSync,
	writeFileSync,
} from "node:fs";

const args = process.argv.slice(2);
if (process.env.FAKE_MARKER)
	appendFileSync(
		process.env.FAKE_MARKER,
		`${JSON.stringify({ args, env: process.env, cwd: process.cwd() })}\n`,
	);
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
	process.stderr.write("fake codex: boom\n");
	process.exit(1);
}
const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);
const resume = args[1] === "resume";
const dashes = args.indexOf("--");
const thread = resume
	? args[dashes + 1]
	: "22222222-2222-2222-2222-222222222222";
emit({ type: "thread.started", thread_id: thread });
emit({ type: "turn.started" });
const usage = {
	input_tokens: 1000,
	cached_input_tokens: 200,
	cache_write_input_tokens: 0,
	output_tokens: 0,
	reasoning_output_tokens: 0,
};
if (mode === "tokens") {
	setInterval(() => emit({ type: "turn.completed", usage }), 20);
} else {
	const sleep = Number(process.env.FAKE_SLEEP_MS ?? 0);
	if (sleep > 0) await new Promise((r) => setTimeout(r, sleep));
	const output =
		mode === "bad_output"
			? { items: "x" }
			: round !== undefined
				? round
				: process.env.FAKE_OUTPUT
					? JSON.parse(process.env.FAKE_OUTPUT)
					: { headline: "codex 简报", items: [] };
	emit({
		type: "item.completed",
		item: { id: "item_1", type: "agent_message", text: JSON.stringify(output) },
	});
	emit({ type: "turn.completed", usage: { ...usage, output_tokens: 50 } });
	process.exit(0);
}
