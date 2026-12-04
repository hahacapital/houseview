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

// Like OpenAI strict structured outputs (selfcheck --live, 2026-12-04): a schema object
// must list every property in `required` and be closed, else the API returns 400; the
// model then fills every property, writing null for the ones it leaves out.
const schemaAt = args.indexOf("--output-schema");
const schema =
	schemaAt >= 0 ? JSON.parse(readFileSync(args[schemaAt + 1], "utf8")) : null;
function strictProblem(node, path) {
	if (Array.isArray(node)) {
		for (const x of node) {
			const p = strictProblem(x, path);
			if (p) return p;
		}
		return null;
	}
	if (typeof node !== "object" || node === null) return null;
	if (node.properties) {
		const keys = Object.keys(node.properties);
		const req = node.required ?? [];
		const missing = keys.find((k) => !req.includes(k));
		if (missing !== undefined)
			return `In context=(${path}), 'required' is required to be supplied and to be an array including every key in properties. Missing '${missing}'.`;
		if (node.additionalProperties !== false)
			return `In context=(${path}), 'additionalProperties' is required to be supplied and to be false.`;
	}
	for (const [k, v] of Object.entries(node)) {
		const p = strictProblem(v, k === "properties" ? path : `${path}${k},`);
		if (p) return p;
	}
	return null;
}
const branch = (s) =>
	s?.anyOf ? (s.anyOf.find((b) => b.type !== "null") ?? s) : s;
function fillNulls(value, s) {
	s = branch(s);
	if (Array.isArray(value)) return value.map((v) => fillNulls(v, s?.items));
	if (typeof value !== "object" || value === null || !s?.properties)
		return value;
	const out = {};
	for (const [k, sub] of Object.entries(s.properties))
		out[k] = k in value ? fillNulls(value[k], sub) : null;
	return out;
}
const problem = schema ? strictProblem(schema, "") : null;
if (problem) {
	emit({
		type: "error",
		error: {
			message: `Invalid schema for response_format 'codex_output_schema': ${problem}`,
			type: "invalid_request_error",
			code: "invalid_json_schema",
		},
		status: 400,
	});
	process.stderr.write("Reading additional input from stdin...\n");
	process.exit(1);
}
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
		item: {
			id: "item_1",
			type: "agent_message",
			text: JSON.stringify(schema ? fillNulls(output, schema) : output),
		},
	});
	emit({ type: "turn.completed", usage: { ...usage, output_tokens: 50 } });
	process.exit(0);
}
