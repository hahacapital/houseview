import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { harnessEnv, spawnCapture } from "../src/index.js";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitGone(pid: number, ms: number): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (!alive(pid)) return true;
		await new Promise((r) => setTimeout(r, 50));
	}
	return !alive(pid);
}

// Child prints the grandchild pid, then both idle forever. The grandchild
// inherits the child's stdio, so it also holds our stdout pipe open.
const PARENT = `
const { spawn } = require("node:child_process");
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
process.stdout.write("grandchild " + g.pid + "\\n");
setInterval(() => {}, 1000);
`;

describe("spawnCapture", () => {
	it("captures stdout, stderr and the exit code", async () => {
		const r = await spawnCapture(
			process.execPath,
			[
				"-e",
				"process.stdout.write('out'); process.stderr.write('err'); process.exit(3)",
			],
			{ cwd: tmpdir(), env: process.env, timeoutMs: 10_000 },
		);
		expect(r).toEqual({
			code: 3,
			stdout: "out",
			stderr: "err",
			timedOut: false,
			aborted: false,
		});
	});

	it("passes stdin when given", async () => {
		const r = await spawnCapture(
			process.execPath,
			["-e", "process.stdin.pipe(process.stdout)"],
			{ cwd: tmpdir(), env: process.env, timeoutMs: 10_000, stdin: "hello" },
		);
		expect(r.stdout).toBe("hello");
	});

	it("kills the process group on timeout", async () => {
		const r = await spawnCapture(process.execPath, ["-e", PARENT], {
			cwd: tmpdir(),
			env: process.env,
			timeoutMs: 1000,
		});
		expect(r.timedOut).toBe(true);
		expect(r.aborted).toBe(false);
		const m = /grandchild (\d+)/.exec(r.stdout);
		expect(m).not.toBeNull();
		expect(await waitGone(Number(m?.[1]), 5000)).toBe(true);
	}, 20_000);

	it("abort", async () => {
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 300);
		const t0 = Date.now();
		const r = await spawnCapture(process.execPath, ["-e", PARENT], {
			cwd: tmpdir(),
			env: process.env,
			timeoutMs: 60_000,
			signal: ac.signal,
		});
		expect(r.aborted).toBe(true);
		expect(r.timedOut).toBe(false);
		expect(Date.now() - t0).toBeLessThan(10_000);
		const m = /grandchild (\d+)/.exec(r.stdout);
		expect(await waitGone(Number(m?.[1]), 5000)).toBe(true);
	}, 20_000);

	it("an already-aborted signal kills at once", async () => {
		const ac = new AbortController();
		ac.abort();
		const r = await spawnCapture(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{ cwd: tmpdir(), env: process.env, timeoutMs: 60_000, signal: ac.signal },
		);
		expect(r.aborted).toBe(true);
	}, 20_000);

	it("rejects when the executable is missing", async () => {
		await expect(
			spawnCapture("/nonexistent/hv-no-such-bin", [], {
				cwd: tmpdir(),
				env: process.env,
				timeoutMs: 5000,
			}),
		).rejects.toThrow(/ENOENT/);
	});
});

describe("harnessEnv", () => {
	it("drops credentials and points HOUSEVIEW_HOME at the case home", () => {
		const base = {
			PATH: "/usr/bin",
			ANTHROPIC_API_KEY: "a",
			ANTHROPIC_AUTH_TOKEN: "at",
			OPENAI_API_KEY: "o",
			HOUSEVIEW_TOKEN: "t",
			HOUSEVIEW_HOME: "/home/me/.houseview",
		};
		const env = harnessEnv(base, "/tmp/case-home");
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.OPENAI_API_KEY).toBeUndefined();
		expect(env.HOUSEVIEW_TOKEN).toBeUndefined();
		expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
		expect("ANTHROPIC_API_KEY" in env).toBe(false);
		expect(env.HOUSEVIEW_HOME).toBe("/tmp/case-home");
		expect(env.MCP_TOOL_TIMEOUT).toBe("360000");
		expect(env.PATH).toBe("/usr/bin");
		expect(base.ANTHROPIC_API_KEY).toBe("a"); // input untouched
	});
});
