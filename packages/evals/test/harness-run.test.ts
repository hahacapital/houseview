import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	claudeHarness,
	codexHarness,
	type HarnessRun,
	pluginDir,
	pluginSkillNames,
} from "../src/index.js";

const FIX = join(import.meta.dirname, "fixtures");

// A stand-in binary: records argv/env, prints $REPLAY_FILE, then behaves per $REPLAY_MODE.
// With $REPLAY_PRINTED set it creates that file once the output is in the pipe.
const REPLAY = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] === "--version") { console.log("replay 1.0"); process.exit(0); }
fs.writeFileSync(process.env.REPLAY_ARGS, JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd() }));
const m = process.env.REPLAY_MODE;
if (m === "fail") { process.stderr.write("line1\\nfatal: boom\\n"); process.exit(2); }
process.stdout.write(fs.readFileSync(process.env.REPLAY_FILE, "utf8"), () => {
	if (process.env.REPLAY_PRINTED) fs.writeFileSync(process.env.REPLAY_PRINTED, "");
});
if (m === "hang") setInterval(() => {}, 1000);
if (m === "exit3") process.exit(3);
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
	vi.useRealTimers();
	rmSync(dir, { recursive: true, force: true });
	for (const k of [
		"REPLAY_ARGS",
		"REPLAY_FILE",
		"REPLAY_MODE",
		"REPLAY_PRINTED",
		"ANTHROPIC_API_KEY",
	]) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});

// Real timers, kept for polling while a test has the harness's timers on a fake clock.
const realSetTimeout = globalThis.setTimeout;

/** Polls for a file a child creates (an event, not a guess at how long it takes). */
async function waitForFile(path: string, ms = 50_000): Promise<void> {
	const end = performance.now() + ms;
	while (!existsSync(path)) {
		if (performance.now() > end) throw new Error(`no ${path}`);
		await new Promise((r) => realSetTimeout(r, 10));
	}
}

/**
 * Runs a hanging stand-in to its timeout, which fires only after the stand-in has printed
 * $REPLAY_FILE: the harness's timer is on a fake clock, so a slow start under load cannot
 * make it time out before there is output to judge.
 */
async function timeOutAfterOutput<T>(
	start: (o: Partial<HarnessRun>) => Promise<T>,
): Promise<T> {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const printed = join(dir, "printed");
	process.env.REPLAY_PRINTED = printed;
	const running = start({
		timeoutMs: 500,
		passEnv: ["REPLAY_ARGS", "REPLAY_FILE", "REPLAY_MODE", "REPLAY_PRINTED"],
	});
	await waitForFile(printed);
	vi.advanceTimersByTime(500);
	const t = await running;
	vi.useRealTimers();
	return t;
}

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
		process.env.REPLAY_PRINTED = join(dir, "printed");
		const ac = new AbortController();
		const running = claudeHarness(bin).run(
			runOf({
				signal: ac.signal,
				passEnv: [
					"REPLAY_ARGS",
					"REPLAY_FILE",
					"REPLAY_MODE",
					"REPLAY_PRINTED",
				],
			}),
		);
		// Abort once the leaking init line is out, however long the stand-in took to start.
		await waitForFile(process.env.REPLAY_PRINTED);
		ac.abort();
		const t = await running;
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/github/);
		expect(t.error).toMatch(/aborted/);
	}, 60_000); // generous: only a hang should hit it

	it("a houseview connection error survives a timeout or an exit code", async () => {
		const lines = readFileSync(join(FIX, "claude-stream.jsonl"), "utf8")
			.split("\n")
			.slice(0, 2);
		const init = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
		init.mcp_servers = [{ name: "houseview", status: "failed" }];
		lines[0] = JSON.stringify(init);
		process.env.REPLAY_FILE = join(dir, "down.jsonl");
		writeFileSync(process.env.REPLAY_FILE, `${lines.join("\n")}\n`);
		process.env.REPLAY_MODE = "hang";
		const t = await timeOutAfterOutput((o) => claudeHarness(bin).run(runOf(o)));
		expect(t.status).toBe("error");
		expect(t.error).toMatch(/houseview MCP server status "failed"/);
		expect(t.error?.endsWith("; timed out")).toBe(true);
		process.env.REPLAY_MODE = "exit3";
		const t2 = await claudeHarness(bin).run(runOf());
		expect(t2.status).toBe("error");
		expect(t2.error?.endsWith("; exited 3")).toBe(true);
	}, 60_000); // generous: only a hang should hit it

	it("with the plugin: --plugin-dir and --tools Skill", async () => {
		process.env.REPLAY_FILE = join(FIX, "claude-stream.jsonl");
		await claudeHarness(bin).run(runOf({ pluginDir: "/repo/plugin" }));
		const { args } = received();
		expect(args[args.indexOf("--plugin-dir") + 1]).toBe("/repo/plugin");
		expect(args[args.indexOf("--tools") + 1]).toBe("Skill");
	});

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

	it("with the plugin: copies its skills into the workdir, skips user skills", async () => {
		process.env.REPLAY_FILE = join(FIX, "codex-events.jsonl");
		const roots = join(dir, "user-skills");
		mkdirSync(join(roots, "share"), { recursive: true });
		writeFileSync(join(roots, "share", "SKILL.md"), "x");
		const work = join(dir, "work");
		mkdirSync(work);
		const t = await codexHarness(bin, undefined, { skillRoots: [roots] }).run(
			runOf({ workdir: work, pluginDir: pluginDir() }),
		);
		expect(t.status).toBe("ok");
		expect(
			existsSync(join(work, ".agents", "skills", "houseview", "SKILL.md")),
		).toBe(true);
		const { args } = received();
		expect(args).not.toContain("skills.include_instructions=false");
		expect(args).toContain(
			`skills.config=[{path=${JSON.stringify(join(roots, "share", "SKILL.md"))},enabled=false}]`,
		);
	});

	it("with the plugin: AGENTS.md carries every skill body and reference file; raises the doc cap", async () => {
		process.env.REPLAY_FILE = join(FIX, "codex-events.jsonl");
		const work = join(dir, "work");
		mkdirSync(work);
		await codexHarness(bin, undefined, { skillRoots: [] }).run(
			runOf({ workdir: work, pluginDir: pluginDir() }),
		);
		const md = readFileSync(join(work, "AGENTS.md"), "utf8");
		expect(
			md.startsWith(
				"评测环境没有 shell，下面预先给出 Houseview 插件各技能的正文（相当于你已经读过这些 SKILL.md）。\n",
			),
		).toBe(true);
		for (const n of pluginSkillNames(pluginDir()))
			expect(md).toContain(`## 技能：${n}\n`);
		expect(md).toContain("### rule-reference.md\n");
		expect(md).toContain("### reading-earnings.md\n");
		// frontmatter is stripped
		expect(md).not.toMatch(/^name: /m);
		expect(md).not.toMatch(/^description: /m);
		expect(received().args).toContain("project_doc_max_bytes=1048576");
	});

	it("without the plugin: no AGENTS.md, no doc cap", async () => {
		process.env.REPLAY_FILE = join(FIX, "codex-events.jsonl");
		const work = join(dir, "work");
		mkdirSync(work);
		await codexHarness(bin).run(runOf({ workdir: work }));
		expect(existsSync(join(work, "AGENTS.md"))).toBe(false);
		expect(received().args.join(" ")).not.toContain("project_doc_max_bytes");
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
		const t = await timeOutAfterOutput((o) => codexHarness(bin).run(runOf(o)));
		expect(t.status).toBe("env_leak");
		expect(t.error).toMatch(/github/);
		expect(t.error).toMatch(/timed out/);
	}, 60_000); // generous: only a hang should hit it

	it("abort", async () => {
		process.env.REPLAY_FILE = join(FIX, "codex-events.jsonl");
		process.env.REPLAY_MODE = "hang";
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 300);
		const t = await codexHarness(bin).run(runOf({ signal: ac.signal }));
		expect(t.status).toBe("aborted");
	}, 15_000);
});
