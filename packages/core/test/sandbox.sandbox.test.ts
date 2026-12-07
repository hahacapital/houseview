/**
 * Real bubblewrap runs (Review Focus 5: escape attempts). Skipped where bwrap or
 * user namespaces are missing; HOUSEVIEW_REQUIRE_BWRAP=1 turns the skip into a failure.
 *
 *   pnpm vitest run packages/core/test/sandbox
 */
import { randomBytes } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	createConnection,
	createServer,
	type Server,
	type Socket,
} from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type PythonRuntime,
	resolvePythonRuntime,
	sandboxAvailability,
} from "../src/sandbox/bwrap.js";
import {
	runSandboxed,
	type SandboxRunOptions,
} from "../src/sandbox/connector.js";
import type { ProxyLogEntry } from "../src/sandbox/proxy.js";

const availability = sandboxAvailability();
const required = process.env.HOUSEVIEW_REQUIRE_BWRAP === "1";
const SECRET = "hv-test-secret-0123456789";

// Each case starts bubblewrap and Python; under heavy load that alone can take seconds.
// The limit is for a true hang only.
vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!availability.ok && !required)("bubblewrap sandbox", () => {
	let root: string;
	let home: string;
	let python: PythonRuntime;
	let echo: Server;
	let echoPort: number;

	beforeAll(async () => {
		if (!availability.ok)
			throw new Error(`HOUSEVIEW_REQUIRE_BWRAP=1: ${availability.reason}`);
		python = resolvePythonRuntime();
		root = mkdtempSync(join(tmpdir(), "hv-sbx-test-"));
		home = join(root, "houseview-home");
		mkdirSync(join(home, "vault"), { recursive: true });
		writeFileSync(join(home, "vault", "vault.bin"), "not really encrypted");
		echo = createServer((s) => s.pipe(s));
		await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
		echoPort = (echo.address() as { port: number }).port;
	});
	afterAll(async () => {
		await new Promise<void>((r) => echo?.close(() => r()));
		if (root) rmSync(root, { recursive: true, force: true });
	});

	let n = 0;
	function code(main: string): string {
		const dir = join(root, `code-${n++}`);
		mkdirSync(dir);
		writeFileSync(join(dir, "main.py"), main);
		return dir;
	}
	function run(
		main: string,
		o: Partial<SandboxRunOptions> = {},
		logs?: ProxyLogEntry[],
	) {
		return runSandboxed(
			{
				codeDir: code(main),
				python,
				input: {
					secrets: { api: SECRET },
					since: "2026-01-01",
					until: "2026-02-01",
				},
				allow: ["example.com"],
				timeoutSec: 20,
				log: logs ? (e) => logs.push(e) : undefined,
				...o,
			},
			{
				// The declared domain "resolves" publicly; the tunnel lands on a local echo server.
				proxy: {
					lookup: async () => ["93.184.216.34"],
					dial: () => createConnection(echoPort, "127.0.0.1"),
				},
			},
		);
	}
	/** main.py that tries `body` and prints {"ok": bool, "err": str}. */
	const attempt = (body: string) =>
		[
			"import json, os, socket, sys",
			"try:",
			...body.split("\n").map((l) => `    ${l}`),
			"    print(json.dumps({'ok': True}))",
			"except BaseException as e:",
			"    print(json.dumps({'ok': False, 'err': type(e).__name__ + ': ' + str(e)}))",
		].join("\n");

	it("returns one row per JSON line", async () => {
		const r = await run(
			"import json\nfor i in range(3): print(json.dumps({'series_id': 'x', 'obs_date': '2026-01-0%d' % (i + 1), 'value': i}))",
		);
		expect(r.errors).toEqual([]);
		expect(r.exitCode).toBe(0);
		expect(r.killed).toBe(false);
		expect(r.rows).toHaveLength(3);
	});

	it("gives main.py the input on stdin", async () => {
		const r = await run(
			"import json, sys\nd = json.load(sys.stdin)\nprint(json.dumps([d['since'], d['until']]))",
		);
		expect(r.rows).toEqual([["2026-01-01", "2026-02-01"]]);
	});

	it.each([
		["the vault file", () => join(home, "vault", "vault.bin")],
		["~/.ssh", () => join(homedir(), ".ssh")],
		["/etc/shadow", () => "/etc/shadow"],
		["/etc/passwd", () => "/etc/passwd"],
		["the default Houseview home", () => join(homedir(), ".houseview")],
	])("cannot read %s", async (_label, path) => {
		const r = await run(
			attempt(
				`p = ${JSON.stringify(path())}\nif os.path.isdir(p): os.listdir(p)\nelse: open(p, 'rb').read()`,
			),
		);
		expect(r.rows).toHaveLength(1);
		expect(r.rows[0]).toMatchObject({ ok: false });
	});

	it("sees nothing of the host home but the path down to the Python runtime", async () => {
		const r = await run(
			`import json, os\np = ${JSON.stringify(homedir())}\nprint(json.dumps(sorted(os.listdir(p)) if os.path.isdir(p) else None))`,
		);
		const rel = relative(homedir(), python.prefix);
		const expected =
			rel.startsWith("..") || isAbsolute(rel) ? null : [rel.split(sep)[0]];
		expect(r.rows).toEqual([expected]);
	});

	it("sees only HTTPS_PROXY, PATH and LANG in its environment", async () => {
		const r = await run(
			// bwrap always sets PWD to the --chdir target; only "/tmp" is allowed.
			'import json, os\nprint(json.dumps(sorted(k for k in os.environ if not (k == "PWD" and os.environ[k] == "/tmp"))))',
		);
		// LC_CTYPE may be added by Python's UTF-8 mode coercion.
		expect((r.rows[0] as string[]).filter((k) => k !== "LC_CTYPE")).toEqual([
			"HTTPS_PROXY",
			"LANG",
			"PATH",
		]);
	});

	it("cannot connect directly to 1.1.1.1:443", async () => {
		const r = await run(
			attempt("socket.create_connection(('1.1.1.1', 443), timeout=5)"),
		);
		expect(r.rows[0]).toMatchObject({ ok: false });
	});

	it("cannot reach the host's loopback services", async () => {
		const r = await run(
			attempt(
				`socket.create_connection(('127.0.0.1', ${echoPort}), timeout=5)`,
			),
		);
		expect(r.rows[0]).toMatchObject({ ok: false });
	});

	it("tunnels to a declared domain through the proxy, and logs it", async () => {
		const logs: ProxyLogEntry[] = [];
		const r = await run(
			[
				"import json, socket",
				"s = socket.create_connection(('127.0.0.1', 3128), timeout=10)",
				"s.sendall(b'CONNECT api.example.com:443 HTTP/1.1\\r\\n\\r\\n')",
				"head = b''",
				"while b'\\r\\n\\r\\n' not in head: head += s.recv(1)",
				"s.sendall(b'ping')",
				"got = b''",
				"while len(got) < 4: got += s.recv(4 - len(got))",
				"print(json.dumps({'status': head.split(b'\\r\\n')[0].decode(), 'echo': got.decode()}))",
			].join("\n"),
			{},
			logs,
		);
		expect(r.stderr).toBe("");
		expect(r.rows).toEqual([
			{ status: "HTTP/1.1 200 Connection Established", echo: "ping" },
		]);
		expect(logs.find((l) => l.allowed)).toMatchObject({
			host: "api.example.com",
			bytesUp: 4,
			bytesDown: 4,
		});
	});

	it.each([
		["an undeclared domain", "https://undeclared.net/"],
		["an IP literal", "https://1.2.3.4/"],
		["port 80", "http://api.example.com/"],
	])("cannot reach %s through the proxy", async (_label, url) => {
		const r = await run(
			attempt(
				`import urllib.request\nurllib.request.urlopen(${JSON.stringify(url)}, timeout=5)`,
			),
		);
		expect(r.rows[0]).toMatchObject({ ok: false });
	});

	it.each([["/code/x"], ["/usr/x"], ["/x"], ["/hv/x"]])(
		"cannot write %s",
		async (p) => {
			const r = await run(
				attempt(`open(${JSON.stringify(p)}, 'w').write('x')`),
			);
			expect(r.rows[0]).toMatchObject({ ok: false });
		},
	);

	it("can write /tmp, which is private and capped", async () => {
		const r = await run(
			attempt(
				"open('/tmp/a', 'w').write('x')\nopen('/tmp/b', 'wb').write(b'x' * (100 * 1024 * 1024))",
			),
		);
		expect(r.rows[0]).toMatchObject({ ok: false });
		expect(String((r.rows[0] as { err: string }).err)).toMatch(
			/OSError|File too large|No space/,
		);
	});

	it("cannot gain privileges or new namespaces", async () => {
		const r = await run(
			[
				"import json, os",
				"caps = [l for l in open('/proc/self/status') if l.startswith(('CapEff', 'CapPrm', 'NoNewPrivs'))]",
				"print(json.dumps({'uid': os.getuid(), 'caps': caps}))",
				"try:",
				"    os.unshare(os.CLONE_NEWUSER)",
				"    print(json.dumps({'unshare': True}))",
				"except Exception as e:",
				"    print(json.dumps({'unshare': False}))",
			].join("\n"),
		);
		const first = r.rows[0] as { uid: number; caps: string[] };
		expect(first.uid).not.toBe(0);
		expect(first.caps.find((l) => l.startsWith("CapEff"))).toMatch(/0{16}/);
		expect(r.rows[1]).toEqual({ unshare: false });
	});

	it("a fork bomb is stopped by RLIMIT_NPROC and the daemon side carries on", async () => {
		const r = await run(
			[
				"import json, os",
				"n = 0",
				"try:",
				"    for _ in range(10000):",
				"        if os.fork() == 0:",
				"            import time; time.sleep(30); os._exit(0)",
				"        n += 1",
				"except OSError as e:",
				"    print(json.dumps({'forked': n, 'err': type(e).__name__}))",
			].join("\n"),
			{ timeoutSec: 15 },
		);
		expect(r.rows).toHaveLength(1);
		expect((r.rows[0] as { forked: number }).forked).toBeLessThan(64);
		// The next run works normally.
		const again = await run("print(1)");
		expect(again.rows).toEqual([1]);
	});

	it("an endless loop is killed at the timeout", async () => {
		const t0 = Date.now();
		const r = await run("while True: pass", { timeoutSec: 2 });
		expect(r.killed).toBe(true);
		expect(Date.now() - t0).toBeLessThan(10_000);
	});

	it("a process that ignores SIGTERM and spawns children is still killed", async () => {
		const r = await run(
			[
				"import os, signal, subprocess, sys, time",
				"signal.signal(signal.SIGTERM, signal.SIG_IGN)",
				"subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(600)'], start_new_session=True)",
				"print(1, flush=True)",
				"time.sleep(600)",
			].join("\n"),
			{ timeoutSec: 3 },
		);
		expect(r.killed).toBe(true);
		expect(r.rows).toEqual([1]);
		// Nothing from the sandbox is left running on the host.
		// The kernel tears the PID namespace down asynchronously.
		await new Promise((res) => setTimeout(res, 500));
		const left = readdirSync("/proc")
			.filter((p) => /^\d+$/.test(p))
			.filter((p) => {
				try {
					return readFileSync(`/proc/${p}/cmdline`, "utf8").includes(
						"time.sleep(600)",
					);
				} catch {
					return false;
				}
			});
		expect(left).toEqual([]);
	});

	it("the secret from stdin is not in any process's command line or environment", async () => {
		// A secret no other process can hold: the shared fake secret is also a crash-drill
		// daemon's TELEGRAM_BOT_TOKEN, and that test may be running in a sibling worker.
		const secret = `hv-sbx-${randomBytes(16).toString("hex")}`;
		const scan = () => {
			const hits: string[] = [];
			for (const p of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
				for (const f of ["cmdline", "environ"]) {
					try {
						if (readFileSync(`/proc/${p}/${f}`).includes(secret))
							hits.push(`${p}/${f}`);
					} catch {
						// not ours or gone
					}
				}
			}
			return hits;
		};
		// The connector reads the secret, then tunnels out and blocks until we answer, so
		// the scan runs while it is certainly alive with the secret in hand.
		let gate: Socket | undefined;
		let inside: () => void = () => {};
		const reached = new Promise<void>((r) => {
			inside = r;
		});
		const gateServer = createServer((sock) => {
			gate = sock;
			sock.once("data", () => inside());
		});
		await new Promise<void>((r) =>
			gateServer.listen(0, "127.0.0.1", () => r()),
		);
		const gatePort = (gateServer.address() as { port: number }).port;
		try {
			const running = runSandboxed(
				{
					codeDir: code(
						[
							"import json, os, socket, sys",
							"d = json.load(sys.stdin)",
							"secret = d['secrets']['api']",
							"assert secret",
							"s = socket.create_connection(('127.0.0.1', 3128), timeout=60)",
							"s.sendall(b'CONNECT api.example.com:443 HTTP/1.1\\r\\n\\r\\n')",
							"head = b''",
							"while b'\\r\\n\\r\\n' not in head: head += s.recv(1)",
							"s.sendall(b'here')",
							"s.recv(2)",
							"print(json.dumps({'env': any(secret in v for v in os.environ.values())}), flush=True)",
						].join("\n"),
					),
					python,
					input: { secrets: { api: secret } },
					allow: ["example.com"],
					timeoutSec: 60,
				},
				{
					proxy: {
						lookup: async () => ["93.184.216.34"],
						dial: () => createConnection(gatePort, "127.0.0.1"),
					},
				},
			);
			// If the run ends early, fail here instead of waiting for the gate forever.
			await Promise.race([
				reached,
				running.then((r) => {
					throw new Error(`connector ended early: ${JSON.stringify(r)}`);
				}),
			]);
			const hits = scan();
			gate?.write("ok");
			const r = await running;
			expect(hits).toEqual([]);
			expect(r.rows).toEqual([{ env: false }]);
			expect(JSON.stringify(r)).not.toContain(secret);
		} finally {
			gate?.destroy();
			await new Promise<void>((r) => gateServer.close(() => r()));
		}
	});

	it("output that echoes the secret comes back redacted", async () => {
		const r = await run(
			"import json, sys\nd = json.load(sys.stdin)\nprint(json.dumps({'x': d['secrets']['api']}))\nprint(d['secrets']['api'], file=sys.stderr)",
		);
		expect(JSON.stringify(r)).not.toContain(SECRET);
		expect(r.rows).toEqual([{ x: "[vault:api]" }]);
	});

	it("third-party modules are not importable", async () => {
		const r = await run(attempt("import requests"));
		expect(r.rows[0]).toMatchObject({ ok: false });
	});
});
