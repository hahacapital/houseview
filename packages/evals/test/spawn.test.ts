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
