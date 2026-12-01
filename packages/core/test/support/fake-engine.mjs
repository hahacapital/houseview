// Fake DataEngine: NDJSON JSON-RPC on stdio. Methods: echo, slow {ms}, hang, crash, garbage, pid, err, big {n}
import { createInterface } from "node:readline";

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
// Unlike the real engine this one answers concurrently, so tests can force out-of-order replies.
// With the "sequential" argument it handles one request at a time, like the real engine.
const sequential = process.argv.includes("sequential");
let chain = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
	if (!sequential) return handle(line);
	chain = chain.then(() => handle(line));
});
function handle(line) {
	const { id, method, params } = JSON.parse(line);
	if (sequential && (method === "slowseq" || method === "quick")) {
		return new Promise((r) =>
			setTimeout(() => {
				out({ jsonrpc: "2.0", id, result: params });
				r();
			}, params.ms),
		);
	}
	switch (method) {
		case "echo":
			return out({ jsonrpc: "2.0", id, result: params });
		case "slow":
			return void setTimeout(
				() => out({ jsonrpc: "2.0", id, result: params }),
				params.ms,
			);
		case "hang":
			return;
		case "crash":
			return process.exit(3);
		case "garbage":
			return void process.stdout.write("not json\n");
		case "pid":
			return out({ jsonrpc: "2.0", id, result: process.pid });
		case "err":
			return out({
				jsonrpc: "2.0",
				id,
				error: { code: -32602, message: "bad rule" },
			});
		case "big":
			return out({ jsonrpc: "2.0", id, result: "x".repeat(params.n) });
		case "noise":
			console.error("line1\nline2");
			return out({ jsonrpc: "2.0", id, result: null });
	}
}
process.stdin.on("end", () => process.exit(0));
