import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	BOOTSTRAP_PATH,
	type BwrapLayout,
	buildBwrapArgs,
	resolvePythonRuntime,
	SandboxUnavailable,
	sandboxAvailability,
} from "../src/sandbox/bwrap.js";
import {
	runJsonLines,
	runSandboxed,
	secretRedactor,
} from "../src/sandbox/connector.js";
import { type ProxyLogEntry, startProxy } from "../src/sandbox/proxy.js";

const RUNTIME = {
	exe: "/opt/py/cpython-3.13.14/bin/python3.13",
	prefix: "/opt/py/cpython-3.13.14",
	cafile: "/etc/ssl/cert.pem",
};

function layout(over: Partial<BwrapLayout> = {}): BwrapLayout {
	return {
		python: RUNTIME,
		codeDir: "/data/hv/series/connectors/acme/staging/abc",
		bootstrapPath: "/repo/packages/core/src/sandbox/bootstrap.py",
		proxySocket: "/tmp/hv-sbx-1/proxy.sock",
		caBundle: "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
		rootLinks: [
			{ path: "/bin", symlink: "usr/bin" },
			{ path: "/lib", symlink: "usr/lib" },
			{ path: "/lib64", symlink: "usr/lib64" },
		],
		features: { size: true, disableUserns: true },
		memMb: 512,
		tmpMb: 64,
		...over,
	};
}

/** [flag, a, b] triples for every mount-style option in an argv. */
function mounts(argv: string[]): [string, string, string][] {
	const out: [string, string, string][] = [];
	const two = new Set(["--ro-bind", "--bind", "--symlink", "--dev-bind"]);
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i] ?? "";
		if (a === "--") break;
		if (two.has(a)) {
			out.push([a, argv[i + 1] ?? "", argv[i + 2] ?? ""]);
			i += 2;
		}
	}
	return out;
}

function envOf(argv: string[]): Record<string, string> {
	const env: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--") break;
		if (argv[i] === "--setenv") {
			env[argv[i + 1] ?? ""] = argv[i + 2] ?? "";
			i += 2;
		}
	}
	return env;
}

describe("buildBwrapArgs", () => {
	it("isolates everything and drops capabilities before any mount", () => {
		const argv = buildBwrapArgs(layout());
		expect(argv.slice(0, 8)).toEqual([
			"--unshare-all",
			"--unshare-user",
			"--disable-userns",
			"--die-with-parent",
			"--new-session",
			"--clearenv",
			"--cap-drop",
			"ALL",
		]);
		expect(argv).not.toContain("--share-net");
	});

	it("mounts only /usr, the root links, the runtime, the code, bootstrap, CA bundle and the proxy socket", () => {
		const argv = buildBwrapArgs(layout());
		expect(mounts(argv)).toEqual([
			["--ro-bind", "/usr", "/usr"],
			["--symlink", "usr/bin", "/bin"],
			["--symlink", "usr/lib", "/lib"],
			["--symlink", "usr/lib64", "/lib64"],
			["--ro-bind", RUNTIME.prefix, RUNTIME.prefix],
			[
				"--ro-bind",
				"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
				"/etc/ssl/cert.pem",
			],
			["--ro-bind", "/data/hv/series/connectors/acme/staging/abc", "/code"],
			[
				"--ro-bind",
				"/repo/packages/core/src/sandbox/bootstrap.py",
				"/hv/bootstrap.py",
			],
			["--bind", "/tmp/hv-sbx-1/proxy.sock", "/hv/proxy.sock"],
		]);
	});

	it("gives a size-capped /tmp, private /proc and /dev, read-only root, cwd /tmp", () => {
		const argv = buildBwrapArgs(layout()).join(" ");
		expect(argv).toContain(`--size ${64 * 1024 * 1024} --tmpfs /tmp`);
		expect(argv).toContain("--proc /proc");
		expect(argv).toContain("--dev /dev");
		expect(argv).toContain("--remount-ro /");
		expect(argv).toContain("--chdir /tmp");
	});

	it("sets only HTTPS_PROXY, PATH and LANG", () => {
		expect(envOf(buildBwrapArgs(layout()))).toEqual({
			HTTPS_PROXY: "http://127.0.0.1:3128",
			PATH: "/usr/bin:/bin",
			LANG: "C.UTF-8",
		});
	});

	it("runs the bootstrap with the isolated interpreter and the memory limit, with no secrets in argv", () => {
		const argv = buildBwrapArgs(layout({ memMb: 256 }));
		const tail = argv.slice(argv.indexOf("--") + 1);
		expect(tail).toEqual([
			RUNTIME.exe,
			"-I",
			"-S",
			"-B",
			"-X",
			"utf8",
			"/hv/bootstrap.py",
			"--mem-mb",
			"256",
		]);
	});

	it("falls back when the installed bwrap lacks --size or --disable-userns", () => {
		const argv = buildBwrapArgs(
			layout({ features: { size: false, disableUserns: false } }),
		);
		expect(argv).not.toContain("--size");
		expect(argv).not.toContain("--disable-userns");
		expect(argv.join(" ")).toContain("--tmpfs /tmp");
	});

	it("binds real root directories read-only instead of linking them", () => {
		const argv = buildBwrapArgs(
			layout({ rootLinks: [{ path: "/lib64" }, { path: "/bin" }] }),
		);
		expect(mounts(argv).slice(0, 3)).toEqual([
			["--ro-bind", "/usr", "/usr"],
			["--ro-bind", "/lib64", "/lib64"],
			["--ro-bind", "/bin", "/bin"],
		]);
	});

	it("does not bind a runtime under /usr twice, and skips the CA bundle when there is none", () => {
		const argv = buildBwrapArgs(
			layout({
				python: { exe: "/usr/bin/python3.13", prefix: "/usr", cafile: null },
				caBundle: null,
			}),
		);
		const srcs = mounts(argv).map((m) => m[1]);
		expect(srcs.filter((s) => s === "/usr")).toHaveLength(1);
		expect(srcs).not.toContain(
			"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
		);
	});

	it.each([
		["/"],
		["/home"],
		[homedir()],
		[join(homedir(), "..")],
		["relative/py"],
	])("refuses to expose %s as the Python runtime", (prefix) => {
		expect(() =>
			buildBwrapArgs(
				layout({
					python: { exe: `${prefix}/bin/python3`, prefix, cafile: null },
				}),
			),
		).toThrow(/沙箱/);
	});

	it.each([["/"], [homedir()], ["/home"], ["rel/code"]])(
		"refuses %s as the code directory",
		(codeDir) => {
			expect(() => buildBwrapArgs(layout({ codeDir }))).toThrow(/沙箱/);
		},
	);
});

describe("sandboxAvailability", () => {
	let dir: string;
	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "hv-bwrap-path-"));
		mkdirSync(join(dir, "with"));
		writeFileSync(join(dir, "with", "bwrap"), "#!/bin/sh\nexit 0\n");
		chmodSync(join(dir, "with", "bwrap"), 0o755);
		mkdirSync(join(dir, "without"));
	});
	afterAll(() => rmSync(dir, { recursive: true, force: true }));

	it("refuses on macOS", () => {
		const a = sandboxAvailability({ platform: "darwin" });
		expect(a.ok).toBe(false);
		if (!a.ok) expect(a.reason).toMatch(/Linux/);
	});

	it("refuses when bwrap is not on PATH", () => {
		const a = sandboxAvailability({
			platform: "linux",
			pathEnv: join(dir, "without"),
			userNamespaces: () => 100,
		});
		expect(a.ok).toBe(false);
		if (!a.ok) expect(a.reason).toMatch(/bwrap/);
	});

	it("refuses when user namespaces are disabled", () => {
		const a = sandboxAvailability({
			platform: "linux",
			pathEnv: join(dir, "with"),
			userNamespaces: () => 0,
		});
		expect(a.ok).toBe(false);
		if (!a.ok) expect(a.reason).toMatch(/max_user_namespaces/);
	});

	it("finds bwrap on PATH", () => {
		const a = sandboxAvailability({
			platform: "linux",
			pathEnv: `${join(dir, "without")}:${join(dir, "with")}`,
			userNamespaces: () => 100,
		});
		expect(a).toEqual({ ok: true, bwrap: join(dir, "with", "bwrap") });
	});

	it("runSandboxed throws SandboxUnavailable before running anything", async () => {
		const opts = {
			codeDir: dir,
			python: RUNTIME,
			input: { secrets: {} },
			allow: ["example.com"],
		};
		await expect(runSandboxed(opts, { platform: "darwin" })).rejects.toThrow(
			SandboxUnavailable,
		);
		await expect(
			runSandboxed(opts, {
				platform: "linux",
				pathEnv: join(dir, "without"),
			}),
		).rejects.toBeInstanceOf(SandboxUnavailable);
	});
});

describe("secretRedactor", () => {
	it("replaces secrets of 8+ characters with their vault name, longest first", () => {
		const r = secretRedactor({
			api: "hv-test-secret-0123456789",
			api_prefix: "hv-test-secret",
			short: "abc",
		});
		expect(r("x hv-test-secret-0123456789 y hv-test-secret abc")).toBe(
			"x [vault:api] y [vault:api_prefix] abc",
		);
	});

	it("ignores input without a secrets object", () => {
		expect(secretRedactor(undefined)("hv-test-secret-0123456789")).toBe(
			"hv-test-secret-0123456789",
		);
	});
});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe("runJsonLines", () => {
	const node = process.execPath;
	const run = (
		script: string,
		o: Partial<Parameters<typeof runJsonLines>[0]> = {},
	) =>
		runJsonLines({
			command: [node, "-e", script],
			stdin: "",
			timeoutMs: 10_000,
			redact: (s) => s,
			...o,
		});

	it("parses one JSON value per stdout line and keeps stderr", async () => {
		const r = await run(
			`for (let i=0;i<3;i++) console.log(JSON.stringify({i})); console.error("note");`,
		);
		expect(r.rows).toEqual([{ i: 0 }, { i: 1 }, { i: 2 }]);
		expect(r.stderr).toContain("note");
		expect(r.exitCode).toBe(0);
		expect(r.killed).toBe(false);
		expect(r.errors).toEqual([]);
	});

	it("passes stdin to the process", async () => {
		const r = await run(
			`let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify(JSON.parse(s).since)))`,
			{ stdin: JSON.stringify({ since: "2026-01-01" }) },
		);
		expect(r.rows).toEqual(["2026-01-01"]);
	});

	it("reports non-JSON lines without echoing them and keeps the rest", async () => {
		const r = await run(
			`console.log("{bad hv-test-secret-0123456789"); console.log("");  console.log("[1]"); process.stdout.write("{\\"last\\":true}")`,
		);
		expect(r.rows).toEqual([[1], { last: true }]);
		expect(r.errors).toEqual(["第 1 行不是 JSON"]);
		expect(r.errors.join()).not.toContain("hv-test");
	});

	it("kills a process whose line exceeds 64 KiB", async () => {
		const r = await run(
			`process.stdout.write("x".repeat(70*1024)); setTimeout(()=>{}, 30000)`,
		);
		expect(r.killed).toBe(true);
		expect(r.rows).toEqual([]);
		expect(r.errors.join()).toMatch(/64 KiB/);
	});

	it("kills a process that writes too many rows", async () => {
		const r = await run(
			`const s = "1\\n".repeat(50); setInterval(()=>process.stdout.write(s), 1)`,
			{ maxRows: 120 },
		);
		expect(r.killed).toBe(true);
		expect(r.rows).toHaveLength(120);
		expect(r.errors.join()).toMatch(/120/);
	});

	it("kills the whole process group at the timeout", async () => {
		// The timeout is on a fake clock and fires once the child has started its sleeper,
		// however long that took. Without the group kill, the busy loop and the sleeper
		// (which holds stdout) would run until the test's own limit.
		const realSetTimeout = globalThis.setTimeout;
		const realSleep = (ms: number) =>
			new Promise((res) => realSetTimeout(res, ms));
		const marker = join(mkdtempSync(join(tmpdir(), "hv-pg-")), "pid");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let r: Awaited<ReturnType<typeof run>>;
		try {
			const running = run(
				`const c = require("child_process").spawn("sleep", ["600"], {stdio: "inherit"}); require("fs").writeFileSync(${JSON.stringify(marker)}, String(c.pid)); for(;;){}`,
				{ timeoutMs: 1500 },
			);
			const end = performance.now() + 30_000;
			while (!existsSync(marker) || readFileSync(marker, "utf8") === "") {
				if (performance.now() > end) throw new Error("child did not start");
				await realSleep(10);
			}
			vi.advanceTimersByTime(1500);
			r = await running;
		} finally {
			vi.useRealTimers();
		}
		expect(r.killed).toBe(true);
		expect(r.errors.join()).toMatch(/超时/);
		const pid = Number(readFileSync(marker, "utf8"));
		expect(pid).toBeGreaterThan(0);
		// Killed, but kill(pid, 0) works until it is reaped: wait for that.
		const end = performance.now() + 30_000;
		while (alive(pid) && performance.now() < end) await realSleep(20);
		expect(alive(pid)).toBe(false);
	}, 60_000);

	it("redacts rows (keys and values) and stderr", async () => {
		const secret = "hv-test-secret-0123456789";
		const r = await run(
			`console.log(JSON.stringify({["k-"+${JSON.stringify(secret)}]: "v " + ${JSON.stringify(secret)}, n: [${JSON.stringify(secret)}]})); console.error("token=" + ${JSON.stringify(secret)})`,
			{ redact: secretRedactor({ api: secret }) },
		);
		expect(JSON.stringify(r)).not.toContain(secret);
		expect(r.rows).toEqual([
			{ "k-[vault:api]": "v [vault:api]", n: ["[vault:api]"] },
		]);
		expect(r.stderr).toContain("token=[vault:api]");
	});

	it("keeps only the tail of a large stderr", async () => {
		const r = await run(
			`process.stderr.write("a".repeat(200*1024)); process.stderr.write("END")`,
		);
		expect(r.stderr.length).toBeLessThanOrEqual(64 * 1024);
		expect(r.stderr.endsWith("END")).toBe(true);
	});
});

const python = (() => {
	if (spawnSync("uv", ["--version"]).status !== 0) return null;
	try {
		return resolvePythonRuntime();
	} catch {
		return null;
	}
})();

describe.skipIf(python === null)(
	"resolvePythonRuntime and bootstrap.py (host, no bwrap)",
	() => {
		let dir: string;
		let echo: Server;
		let echoPort: number;
		let close: () => Promise<void>;
		let logs: ProxyLogEntry[];
		let port: number;

		beforeAll(async () => {
			dir = mkdtempSync(join(tmpdir(), "hv-boot-"));
			logs = [];
			echo = createServer((s) => s.pipe(s));
			await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
			echoPort = (echo.address() as { port: number }).port;
			({ close } = await startProxy({
				socketPath: join(dir, "proxy.sock"),
				allow: ["example.com"],
				log: (e) => logs.push(e),
				lookup: async () => ["93.184.216.34"],
				dial: () => createConnection(echoPort, "127.0.0.1"),
			}));
			// A free port for the forwarder.
			const probe = createServer();
			await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
			port = (probe.address() as { port: number }).port;
			await new Promise<void>((r) => probe.close(() => r()));
		});
		afterAll(async () => {
			await close();
			await new Promise<void>((r) => echo.close(() => r()));
			rmSync(dir, { recursive: true, force: true });
		});

		it("finds the DataEngine's uv interpreter as a real path", () => {
			if (!python) throw new Error("unreachable");
			expect(python.exe).toBe(realpathSync(python.exe));
			expect(python.exe.startsWith(`${python.prefix}/`)).toBe(true);
			expect(existsSync(python.exe)).toBe(true);
			const v = spawnSync(
				python.exe,
				["-I", "-c", "import sys;print(sys.version_info[:2])"],
				{
					encoding: "utf8",
				},
			);
			expect(v.stdout.trim()).toBe("(3, 13)");
		});

		function boot(main: string, input: object, extra: string[] = []) {
			if (!python) throw new Error("unreachable");
			const mainPath = join(
				dir,
				`main-${Math.random().toString(36).slice(2)}.py`,
			);
			writeFileSync(mainPath, main);
			return runJsonLines({
				command: [
					python.exe,
					"-I",
					"-S",
					"-B",
					"-X",
					"utf8",
					BOOTSTRAP_PATH,
					"--main",
					mainPath,
					"--proxy-sock",
					join(dir, "proxy.sock"),
					"--port",
					String(port),
					"--nproc",
					"0",
					...extra,
				],
				stdin: JSON.stringify(input),
				env: { HTTPS_PROXY: `http://127.0.0.1:${port}`, PATH: "/usr/bin:/bin" },
				timeoutMs: 20_000,
				redact: secretRedactor((input as { secrets?: unknown }).secrets),
			});
		}

		it("hands stdin input to main.py both as stdin and HV_INPUT", async () => {
			const r = await boot(
				[
					"import json, sys",
					"data = json.load(sys.stdin)",
					"print(json.dumps({'since': data['since'], 'same': data == HV_INPUT, 'name': __name__}))",
				].join("\n"),
				{ secrets: {}, since: "2026-01-01", until: "2026-02-01" },
			);
			expect(r.errors).toEqual([]);
			expect(r.stderr).toBe("");
			expect(r.rows).toEqual([
				{ since: "2026-01-01", same: true, name: "__main__" },
			]);
		});

		it("forwards 127.0.0.1:<port> to the proxy socket", async () => {
			const r = await boot(
				[
					"import json, socket",
					`s = socket.create_connection(('127.0.0.1', ${port}))`,
					"s.sendall(b'CONNECT api.example.com:443 HTTP/1.1\\r\\n\\r\\n')",
					"head = b''",
					"while b'\\r\\n\\r\\n' not in head: head += s.recv(1)",
					"s.sendall(b'ping')",
					"got = b''",
					"while len(got) < 4: got += s.recv(4 - len(got))",
					"print(json.dumps({'status': head.split(b'\\r\\n')[0].decode(), 'echo': got.decode()}))",
				].join("\n"),
				{ secrets: {} },
			);
			expect(r.stderr).toBe("");
			expect(r.rows).toEqual([
				{ status: "HTTP/1.1 200 Connection Established", echo: "ping" },
			]);
		});

		it("urllib through HTTPS_PROXY to an undeclared domain fails", async () => {
			const r = await boot(
				[
					"import json, urllib.request",
					"try:",
					"    urllib.request.urlopen('https://undeclared.net/x', timeout=10)",
					"    print(json.dumps({'ok': True}))",
					"except Exception as e:",
					"    print(json.dumps({'ok': False, 'err': str(e)}))",
				].join("\n"),
				{ secrets: {} },
			);
			expect(r.rows).toHaveLength(1);
			expect(r.rows[0]).toMatchObject({ ok: false });
			expect(String((r.rows[0] as { err: string }).err)).toMatch(/403/);
			expect(logs.at(-1)).toMatchObject({
				host: "undeclared.net",
				allowed: false,
			});
		});

		it("caps the address space", async () => {
			const r = await boot(
				[
					"import json",
					"try:",
					"    b = bytearray(400 * 1024 * 1024)",
					"    print(json.dumps({'alloc': True}))",
					"except MemoryError:",
					"    print(json.dumps({'alloc': False}))",
				].join("\n"),
				{ secrets: {} },
				["--mem-mb", "200"],
			);
			expect(r.rows).toEqual([{ alloc: false }]);
		});

		it("caps file size", async () => {
			const out = join(dir, "big.bin");
			const r = await boot(
				[
					"import json",
					"try:",
					`    with open(${JSON.stringify(out)}, 'wb') as f: f.write(b'x' * (2 * 1024 * 1024))`,
					"    print(json.dumps({'wrote': True}))",
					"except OSError as e:",
					"    print(json.dumps({'wrote': False}))",
				].join("\n"),
				{ secrets: {} },
				["--fsize-mb", "1"],
			);
			expect(r.rows).toEqual([{ wrote: false }]);
		});

		it("redacts secrets printed by main.py and its traceback", async () => {
			const secret = "hv-test-secret-0123456789";
			const r = await boot(
				[
					"import json",
					"print(json.dumps({'leak': HV_INPUT['secrets']['api']}))",
					"raise RuntimeError('bad ' + HV_INPUT['secrets']['api'])",
				].join("\n"),
				{ secrets: { api: secret } },
			);
			expect(r.exitCode).not.toBe(0);
			expect(r.rows).toEqual([{ leak: "[vault:api]" }]);
			expect(r.stderr).toContain("RuntimeError: bad [vault:api]");
			expect(JSON.stringify(r)).not.toContain(secret);
		});
	},
);
