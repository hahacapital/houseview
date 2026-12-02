#!/usr/bin/env node
// Stand-in for `claude -p ... --output-format json --json-schema ...` (the judge).
// Prints one JSON object shaped like claude-judge.json, with `structured_output`
// taken from $FAKE_JUDGE_OUT (a JSON string). Optional:
//   FAKE_JUDGE_ARGS  file to write the received argv (JSON) and cwd into
//   FAKE_JUDGE_MODE  "fail" -> stderr + exit 1, "garbage" -> non-JSON stdout
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
// preflight: `--version` and `auth status` (always logged in)
if (args[0] === "--version") {
	console.log("fake-judge 1.0");
	process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
	console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
	process.exit(0);
}
if (process.env.FAKE_JUDGE_ARGS) {
	writeFileSync(
		process.env.FAKE_JUDGE_ARGS,
		JSON.stringify({ args, cwd: process.cwd(), env: process.env }),
	);
}
if (process.env.FAKE_JUDGE_MODE === "fail") {
	process.stderr.write("fake judge: boom\n");
	process.exit(1);
}
if (process.env.FAKE_JUDGE_MODE === "garbage") {
	process.stdout.write("this is not json\n");
	process.exit(0);
}
const out = JSON.parse(process.env.FAKE_JUDGE_OUT ?? "{}");
process.stdout.write(
	`${JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		stop_reason: "tool_use",
		num_turns: 2,
		total_cost_usd: 0.0013383,
		modelUsage: { "claude-haiku-5-5": { costUSD: 0.0013383 } },
		permission_denials: [],
		result: JSON.stringify(out),
		structured_output: out,
	})}\n`,
);
