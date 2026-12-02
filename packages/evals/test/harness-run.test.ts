import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeHarness, codexHarness, type HarnessRun } from "../src/index.js";

const FIX = join(import.meta.dirname, "fixtures");

// A stand-in binary: records argv/env, prints $REPLAY_FILE, then behaves per $REPLAY_MODE.
const REPLAY = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "--version") { console.log("replay 1.0"); process.exit(0); }
fs.writeFileSync(process.env.REPLAY_ARGS, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
const m = process.env.REPLAY_MODE;
if (m === "fail") { process.stderr.write("line1\\nfatal: boom\\n"); process.exit(2); }
process.stdout.write(fs.readFileSync(process.env.REPLAY_FILE, "utf8"));
if (m === "hang") setInterval(() => {}, 1000);
`;

let dir: string;
let bin: string;
const saved = { ...process.env };
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hv-hrun-"));
	bin = join(dir, "replay.cjs");
	writeFileSync(bin, REPLAY);
	chmodSync(bin, 0o755);
	process.env.REPLAY_ARGS = join(dir, "args.json");
	process.env.ANTHROPIC_API_KEY = "sk-test";
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	for (const k of [
		"REPLAY_ARGS",
		"REPLAY_FILE",
		"REPLAY_MODE",
		"ANTHROPIC_API_KEY",
	]) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

const runOf = (o: Partial<HarnessRun> = {}): HarnessRun => ({
	prompt: "q",
	workdir: dir,
	caseHome: join(dir, "home"),
	budgetUsd: 1,
	maxTurns: 5,
	timeoutMs: 30_000,
	shim: { command: "/x/tsx", args: ["/x/main.ts"] },
	rawOut: join(dir, "raw", "case.jsonl"),
	passEnv: ["REPLAY_ARGS", "REPLAY_FILE", "REPLAY_MODE"],
	...o,
});
const received = () =>
	JSON.parse(readFileSync(join(dir, "args.json"), "utf8")) as {
		args: string[];
		env: Record<string, string>;
		cwd: string;
	};

describe("claudeHarness.run", () => {
	it("runs, saves raw output, sanitizes env, removes the MCP config", async () => {
		process.env.REPLAY_FILE = join(FIX, "claude-stream.jsonl");
		const h = claudeHarness(bin);
		expect(await h.version()).toBe("replay 1.0");
		const t = await h.run(runOf());
		expect(t.harness).toBe("claude");
		expect(t.status).toBe("ok");
		expect(t.toolCalls).toHaveLength(1);
		expect(readFileSync(join(dir, "raw", "case.jsonl"), "utf8")).toBe(
			readFileSync(join(FIX, "claude-stream.jsonl"), "utf8"),
		);
		const got = received();
		expect(got.env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(got.env.HOUSEVIEW_HOME).toBe(join(dir, "home"));
		const cfg = got.args[got.args.indexOf("--mcp-config") + 1] ?? "";
		expect(cfg.startsWith(dir)).toBe(false); // outside the workdir
		expect(existsSync(cfg)).toBe(false); // cleaned up
	});

	it("non-zero exit without a result -> error with the stderr tail", async () => {
		process.env.REPLAY_MODE = "fail";
		const t = await claudeHarness(bin).run(runOf());
		expect(t.status).toBe("error");
		expect(t.error).toBe("line1\nfatal: boom");
	});

	it("claude leak beats abort, abort kept in error", async () => {
		const lines = readFileSync(join(FIX, "claude-stream.jsonl"), "utf8")
			.split("\n")
			.slice(0, 2); // init + first assistant, then hang
		const init = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
		init.mcp_servers = [{ name: "houseview" }, { name: "github" }];
		lines[0] = JSON.stringify(init);
		process.env.REPLAY_FILE = join(dir, "leak.jsonl");
		writeFileSync(process.env.REPLAY_FILE, `${lines.join("\n")}\n`);
		process.env.REPLAY_MODE = "hang";
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 300);
		const t = await claudeHarness(bin).run(runOf({ signal: ac.signal }));
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/github/);
		expect(t.error).toMatch(/aborted/);
	}, 15_000);

	it("timeout", async () => {
		process.env.REPLAY_FILE = join(FIX, "claude-stream.jsonl");
		process.env.REPLAY_MODE = "hang";
		const t = await claudeHarness(bin).run(runOf({ timeoutMs: 500 }));
		expect(t.status).toBe("timeout");
	}, 15_000);

	it("missing binary: version throws, run reports error", async () => {
		const h = claudeHarness("/nonexistent/hv-claude");
		await expect(h.version()).rejects.toThrow(/hv-claude/);
		expect((await h.run(runOf())).status).toBe("error");
	});
});

describe("codexHarness.run", () => {
	it("always passes -m, defaulting to prices.yaml default_model", async () => {
		process.env.REPLAY_FILE = join(FIX, "codex-events.jsonl");
		const t = await codexHarness(bin).run(runOf());
		expect(t.status).toBe("ok");
		expect(t.model).toBe("gpt-6-luna");
		expect(t.costUsd).toBeGreaterThan(0);
		const { args } = received();
		expect(args[args.indexOf("-m") + 1]).toBe("gpt-6-luna");
		const t2 = await codexHarness(bin).run(runOf({ model: "gpt-5.6-terra" }));
		expect(t2.model).toBe("gpt-5.6-terra");
	});

	it("estimated cost above budget -> over_budget", async () => {
		process.env.REPLAY_FILE = join(FIX, "codex-events.jsonl");
		const t = await codexHarness(bin).run(runOf({ budgetUsd: 0.001 }));
		expect(t.status).toBe("over_budget");
	});

	it("detected leak beats timeout, timeout kept in error", async () => {
		const leak = readFileSync(join(FIX, "codex-events.jsonl"), "utf8")
			.replace('"server":"houseview"', '"server":"github"')
			.split("\n")
			.filter((l) => !l.includes("turn.completed"))
			.join("\n");
		process.env.REPLAY_FILE = join(dir, "leak.jsonl");
		writeFileSync(process.env.REPLAY_FILE, leak);
		process.env.REPLAY_MODE = "hang";
		const t = await codexHarness(bin).run(runOf({ timeoutMs: 500 }));
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/github/);
		expect(t.error).toMatch(/timed out/);
	}, 15_000);

	it("abort", async () => {
		process.env.REPLAY_FILE = join(FIX, "codex-events.jsonl");
		process.env.REPLAY_MODE = "hang";
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 300);
		const t = await codexHarness(bin).run(runOf({ signal: ac.signal }));
		expect(t.status).toBe("aborted");
	}, 15_000);
});
