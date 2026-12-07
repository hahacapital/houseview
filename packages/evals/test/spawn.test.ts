import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessEnv, spawnCapture } from "../src/index.js";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

// Real timers, kept for polling while a test has spawnCapture's timers on a fake clock.
const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));

// A killed process stays visible to kill(pid, 0) until it is reaped, which on a loaded
// machine can take a while: the limit is generous and only matters if it never goes.
async function waitGone(pid: number, ms = 30_000): Promise<boolean> {
	const end = performance.now() + ms;
	while (performance.now() < end) {
		if (!alive(pid)) return true;
		await realSleep(20);
	}
	return !alive(pid);
}

async function waitForFile(path: string, ms = 30_000): Promise<void> {
	const end = performance.now() + ms;
	while (!existsSync(path)) {
		if (performance.now() > end) throw new Error(`no ${path}`);
		await realSleep(10);
	}
}

// Child prints the grandchild pid, then both idle forever. The grandchild
// inherits the child's stdio, so it also holds our stdout pipe open. Once the
// pid line is in the pipe it creates $READY, so a test can act after that.
const PARENT = `
const { spawn } = require("node:child_process");
const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
process.stdout.write("grandchild " + g.pid + "\\n", () => require("node:fs").writeFileSync(process.env.READY, ""));
setInterval(() => {}, 1000);
`;

let readyDir: string | undefined;
/** Env for PARENT, and the path it creates once it has printed. */
function parentEnv(): { env: NodeJS.ProcessEnv; ready: string } {
	readyDir = mkdtempSync(join(tmpdir(), "hv-spawn-"));
	const ready = join(readyDir, "ready");
	return { env: { ...process.env, READY: ready }, ready };
}
afterEach(() => {
	vi.useRealTimers();
	if (readyDir) rmSync(readyDir, { recursive: true, force: true });
	readyDir = undefined;
});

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

	// The timeout is on a fake clock and fires only once the child has printed, so a slow
	// start on a loaded machine cannot make it fire before there is anything to capture.
	it("kills the process group on timeout", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { env, ready } = parentEnv();
		const running = spawnCapture(process.execPath, ["-e", PARENT], {
			cwd: tmpdir(),
			env,
			timeoutMs: 1000,
		});
		await waitForFile(ready);
		vi.advanceTimersByTime(1000);
		const r = await running;
		expect(r.timedOut).toBe(true);
		expect(r.aborted).toBe(false);
		const m = /grandchild (\d+)/.exec(r.stdout);
		expect(m).not.toBeNull();
		expect(await waitGone(Number(m?.[1]))).toBe(true);
	}, 60_000);

	it("abort", async () => {
		const ac = new AbortController();
		const { env, ready } = parentEnv();
		const running = spawnCapture(process.execPath, ["-e", PARENT], {
			cwd: tmpdir(),
			env,
			timeoutMs: 600_000,
			signal: ac.signal,
		});
		await waitForFile(ready);
		ac.abort();
		const r = await running; // without the kill the children idle until the test times out
		expect(r.aborted).toBe(true);
		expect(r.timedOut).toBe(false);
		const m = /grandchild (\d+)/.exec(r.stdout);
		expect(m).not.toBeNull();
		expect(await waitGone(Number(m?.[1]))).toBe(true);
	}, 60_000);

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
	const base = {
		PATH: "/usr/bin",
		HOME: "/u/me",
		USER: "me",
		LANG: "C.UTF-8",
		LC_ALL: "C.UTF-8",
		TERM: "xterm",
		TMPDIR: "/tmp",
		CODEX_HOME: "/u/me/.codex-alt",
		CLAUDE_CONFIG_DIR: "/u/me/.claude-alt",
		XDG_CONFIG_HOME: "/u/me/.config",
		HTTPS_PROXY: "http://proxy:3128",
		ANTHROPIC_API_KEY: "a",
		ANTHROPIC_AUTH_TOKEN: "at",
		ANTHROPIC_BASE_URL: "http://evil",
		OPENAI_API_KEY: "o",
		HOUSEVIEW_TOKEN: "t",
		HOUSEVIEW_HOME: "/u/me/.houseview",
		SEC_USER_AGENT: "test-agent contact",
		FRED_API_KEY: "f",
		CLAUDE_CODE_MESSAGING_TOKEN: "m",
		MCP_CONNECTION_NONBLOCKING: "1",
		SOME_DB_URL: "postgres://u:p@h/db",
		FAKE_MODE: "hang",
	};

	it("keeps only the allowlist, then sets the case home", () => {
		const env = harnessEnv(base, "/tmp/case-home");
		expect(env).toEqual({
			PATH: "/usr/bin",
			HOME: "/u/me",
			USER: "me",
			LANG: "C.UTF-8",
			LC_ALL: "C.UTF-8",
			TERM: "xterm",
			TMPDIR: "/tmp",
			CODEX_HOME: "/u/me/.codex-alt",
			CLAUDE_CONFIG_DIR: "/u/me/.claude-alt",
			XDG_CONFIG_HOME: "/u/me/.config",
			HTTPS_PROXY: "http://proxy:3128",
			HOUSEVIEW_HOME: "/tmp/case-home",
			MCP_TOOL_TIMEOUT: "360000",
		});
		for (const k of [
			"SEC_USER_AGENT",
			"FRED_API_KEY",
			"OPENAI_API_KEY",
			"ANTHROPIC_API_KEY",
			"ANTHROPIC_AUTH_TOKEN",
			"ANTHROPIC_BASE_URL",
			"HOUSEVIEW_TOKEN",
		])
			expect(k in env).toBe(false);
		expect(base.ANTHROPIC_API_KEY).toBe("a"); // input untouched
	});

	it("keeps custom CA bundles and ALL_PROXY, so TLS-intercepting networks still reach the vendor API", () => {
		const net = {
			SSL_CERT_FILE: "/etc/corp/ca.pem",
			SSL_CERT_DIR: "/etc/corp/certs",
			NODE_EXTRA_CA_CERTS: "/etc/corp/extra.pem",
			CODEX_CA_CERTIFICATE: "/etc/corp/codex.pem",
			ALL_PROXY: "socks5://proxy:1080",
			all_proxy: "socks5://proxy:1080",
			// Python-only: neither CLI nor the node shim reads it
			REQUESTS_CA_BUNDLE: "/etc/corp/py.pem",
		};
		const env = harnessEnv(net, "/tmp/h");
		expect(env).toEqual({
			SSL_CERT_FILE: "/etc/corp/ca.pem",
			SSL_CERT_DIR: "/etc/corp/certs",
			NODE_EXTRA_CA_CERTS: "/etc/corp/extra.pem",
			CODEX_CA_CERTIFICATE: "/etc/corp/codex.pem",
			ALL_PROXY: "socks5://proxy:1080",
			all_proxy: "socks5://proxy:1080",
			HOUSEVIEW_HOME: "/tmp/h",
			MCP_TOOL_TIMEOUT: "360000",
		});
	});

	it("passes extra names only when asked (test seam), never secrets by prefix", () => {
		const env = harnessEnv(base, "/tmp/h", ["FAKE_MODE", "MISSING"]);
		expect(env.FAKE_MODE).toBe("hang");
		expect("MISSING" in env).toBe(false);
		expect(harnessEnv(base, "/tmp/h").FAKE_MODE).toBeUndefined();
	});
});

describe("harnessEnv CA settings", () => {
	it("harnessEnv keeps CA settings", () => {
		const env = harnessEnv(
			{
				NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
				SSL_CERT_FILE: "/etc/ssl/cert.pem",
				SSL_CERT_DIR: "/etc/ssl/certs",
			},
			"/tmp/h",
		);
		expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ca.pem");
		expect(env.SSL_CERT_FILE).toBe("/etc/ssl/cert.pem");
		expect(env.SSL_CERT_DIR).toBe("/etc/ssl/certs");
	});
});
