import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zRpcParams, zVaultRpcParams } from "@houseview/protocol";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { rpc as clientRpc, toolCallTimeoutMs } from "../src/daemon/client.js";
import { AlreadyRunning, acquireLock } from "../src/daemon/lock.js";
import { METHODS } from "../src/daemon/methods/index.js";
import { type Daemon, startDaemon } from "../src/daemon/server.js";
import type {
	ConfigService,
	DaemonServices,
	PushService,
	Scheduler,
} from "../src/daemon/services.js";
import { type OutboxRow, StateStore } from "../src/state/store.js";
import { buildLedgerHome } from "./support/ledger-home.js";

const HOLD_LOCK = fileURLToPath(
	new URL("./support/hold-lock.ts", import.meta.url),
);
const FAKE_ENGINE = fileURLToPath(
	new URL("./support/fake-engine.mjs", import.meta.url),
);
let home: string;
const daemons: Daemon[] = [];
const conns: net.Socket[] = [];
const clock = () => DateTime.utc();

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "hv-d-"));
});
afterEach(async () => {
	for (const c of conns.splice(0)) c.destroy();
	for (const d of daemons.splice(0)) await d.close();
	rmSync(home, { recursive: true, force: true });
});

async function start(h = home): Promise<Daemon> {
	const d = await startDaemon({ home: h, clock });
	daemons.push(d);
	return d;
}

type Msg = {
	id: unknown;
	// biome-ignore lint/suspicious/noExplicitAny: test helper reads arbitrary result shapes
	result?: any;
	error?: { code: number; message: string };
};

function open(
	path: string,
): Promise<{ sock: net.Socket; next: () => Promise<Msg> }> {
	return new Promise((resolve, reject) => {
		const sock = net.connect(path);
		conns.push(sock);
		const queue: Msg[] = [];
		const waiters: ((m: Msg) => void)[] = [];
		let buf = "";
		sock.on("data", (d) => {
			buf += d.toString();
			let i = buf.indexOf("\n");
			while (i >= 0) {
				const m = JSON.parse(buf.slice(0, i)) as Msg;
				buf = buf.slice(i + 1);
				const w = waiters.shift();
				if (w) w(m);
				else queue.push(m);
				i = buf.indexOf("\n");
			}
		});
		sock.on("error", reject);
		sock.on("connect", () =>
			resolve({
				sock,
				next: () => {
					const m = queue.shift();
					if (m) return Promise.resolve(m);
					return new Promise<Msg>((r) => waiters.push(r));
				},
			}),
		);
	});
}

async function rpc(
	d: Daemon,
	method: string,
	params?: unknown,
	id: number | string = 1,
): Promise<Msg> {
	const c = await open(d.socketPath);
	c.sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
	const m = await c.next();
	c.sock.destroy();
	return m;
}

function openStore(): StateStore {
	return new StateStore(join(home, "state", "state.sqlite"), clock);
}

describe("daemon", () => {
	test("socket is 0600 and status works", async () => {
		const d = await start();
		expect(statSync(d.socketPath).mode & 0o777).toBe(0o600);
		const r = await rpc(d, "daemon.status", {});
		expect(r.result.pid).toBe(process.pid);
		expect(r.result.home).toBe(home);
		expect(typeof r.result.version).toBe("string");
		expect(r.result.recovered.resetOutbox).toBe(0);
	});

	test("tools.list is scope filtered", async () => {
		const d = await start();
		const all = await rpc(d, "tools.list", {});
		expect(all.result.tools).toHaveLength(29);
		expect(all.result.tools[0].inputSchema).toBeTypeOf("object");
		const store = openStore();
		const tok = store.issueToken({ scopes: ["series"], ttlSec: 600 });
		store.close();
		const some = await rpc(d, "tools.list", { token: tok });
		expect(some.result.tools).toHaveLength(2);
	});

	test("forbidden, unknown tool and bad args", async () => {
		const d = await start();
		const store = openStore();
		const tok = store.issueToken({ scopes: ["news"], ttlSec: 600 });
		store.close();
		const f = await rpc(d, "tools.call", {
			token: tok,
			name: "portfolio_get",
			arguments: {},
		});
		expect(f.error?.code).toBe(-32002);
		const u = await rpc(d, "tools.call", { name: "nope", arguments: {} });
		expect(u.error?.code).toBe(-32601);
		const p = await rpc(d, "tools.call", { name: 5, arguments: {} });
		expect(p.error?.code).toBe(-32602);
		const a = await rpc(d, "tools.call", {
			name: "series_query",
			arguments: { bogus: 1 },
		});
		expect(a.error?.code).toBe(-32602);
	});

	test("main agent can call a tool without token", async () => {
		const d = await start();
		const r = await rpc(d, "tools.call", {
			name: "series_search",
			arguments: { q: "x" },
		});
		expect(r.error).toBeUndefined();
		expect(r.result).toHaveProperty("result");
	});

	test("a DataEngine that exits at once fails the tool with -32003, daemon keeps answering", async () => {
		const d = await startDaemon({
			home,
			clock,
			dataengineCommand: [process.execPath, "-e", "process.exit(3)"],
		});
		daemons.push(d);
		const r = await rpc(d, "tools.call", {
			name: "backtest_run",
			arguments: {
				rule: {
					asset: "TST",
					signal: "1 > 0",
					period: { start: "2026-01-05", end: "2026-01-16" },
				},
			},
		});
		expect(r.error?.code).toBe(-32003);
		expect(r.error?.message).toMatch(/^DataEngine 不可用：/);
		const s = await rpc(d, "daemon.status", {});
		expect(s.result.pid).toBe(process.pid);
	});

	test("a DataEngine timeout is -32003 DataEngine 不可用：超时, daemon keeps answering", async () => {
		const d = await startDaemon({
			home,
			clock,
			dataengineCommand: [process.execPath, FAKE_ENGINE], // never answers backtest_run
			dataengineTimeouts: { timeoutMs: 200 },
		});
		daemons.push(d);
		const r = await rpc(d, "tools.call", {
			name: "backtest_run",
			arguments: {
				rule: {
					asset: "TST",
					signal: "1 > 0",
					period: { start: "2026-01-05", end: "2026-01-16" },
				},
			},
		});
		expect(r.error).toEqual({
			code: -32003,
			message: "DataEngine 不可用：超时",
		});
		const s = await rpc(d, "daemon.status", {});
		expect(s.result.pid).toBe(process.pid);
	});

	test("revoked token is unauthorized", async () => {
		const d = await start();
		const store = openStore();
		const tok = store.issueToken({ scopes: ["news"], ttlSec: 600 });
		const info = store.verifyToken(tok);
		if (!info) throw new Error("no token");
		store.revokeToken(info.id);
		store.close();
		const r = await rpc(d, "tools.list", { token: tok });
		expect(r.error).toEqual({
			code: -32001,
			message: "token 无效、过期或已作废",
		});
	});

	test("attempt-bound token is rejected after finishAttempt", async () => {
		const d = await start();
		const store = openStore();
		const job = store.enqueueJob({ kind: "k", key: "k1", payload: {} });
		const { attempt, token } = store.startAttempt(job.id, {
			scopes: ["news"],
			ttlSec: 600,
		});
		const ok = await rpc(d, "tools.list", { token });
		expect(ok.result.tools).toHaveLength(1);
		store.finishAttempt(attempt.id, { status: "succeeded" });
		store.close();
		const r = await rpc(d, "tools.list", { token });
		expect(r.error?.code).toBe(-32001);
	});

	test("token.issue", async () => {
		const d = await start();
		const r = await rpc(d, "token.issue", { scopes: ["news"], ttl_sec: 60 });
		expect(r.result.token).toMatch(/^hvt_/);
		const withTok = await rpc(d, "token.issue", {
			token: r.result.token,
			scopes: ["news"],
			ttl_sec: 60,
		});
		expect(withTok.error).toEqual({
			code: -32002,
			message: "token.issue 只允许主 agent 调用",
		});
		const bad = await rpc(d, "token.issue", {
			scopes: ["news"],
			ttl_sec: 60,
			parent_token: "garbage",
		});
		expect(bad.error?.code).toBe(-32001);
		const widen = await rpc(d, "token.issue", {
			scopes: ["series"],
			ttl_sec: 60,
			parent_token: r.result.token,
		});
		expect(widen.error?.code).toBe(-32602);
		const child = await rpc(d, "token.issue", {
			scopes: ["news"],
			ttl_sec: 60,
			parent_token: r.result.token,
		});
		expect(child.result.token).toMatch(/^hvt_/);
		const deep = await rpc(d, "token.issue", {
			scopes: ["news"],
			ttl_sec: 60,
			parent_token: child.result.token,
		});
		expect(deep.error?.code).toBe(-32602);
		const store = openStore();
		store.revokeToken(store.verifyToken(r.result.token)?.id as string);
		store.close();
		const revokedParent = await rpc(d, "token.issue", {
			scopes: ["news"],
			ttl_sec: 60,
			parent_token: r.result.token,
		});
		expect(revokedParent.error?.code).toBe(-32001);
		for (const ttl_sec of [0, 86401, 1e300]) {
			const t = await rpc(d, "token.issue", { scopes: ["news"], ttl_sec });
			expect(t.error?.code).toBe(-32602);
		}
	});

	test("daemon.stop and daemon.status with a token are forbidden", async () => {
		const d = await start();
		const store = openStore();
		const tok = store.issueToken({ scopes: ["news"], ttlSec: 600 });
		store.close();
		for (const m of ["daemon.status", "daemon.stop"]) {
			const r = await rpc(d, m, { token: tok });
			expect(r.error?.code).toBe(-32002);
		}
		const st = await rpc(d, "daemon.status", {});
		expect(st.result.pid).toBe(process.pid);
	});

	test("bad input does not break the connection", async () => {
		const d = await start();
		const c = await open(d.socketPath);
		const big = `${"x".repeat(2 * 1024 * 1024)}\n`;
		c.sock.write(
			`{"jsonrpc":"2.0","id":1,"method":"nope"}\n{bad json}\n${big}{"jsonrpc":"2.0","id":2,"method":"daemon.status","params":{}}\n`,
		);
		const got: Msg[] = [];
		for (let i = 0; i < 4; i++) got.push(await c.next());
		const codes = got
			.map((g) => `${String(g.id)}:${g.error?.code ?? "ok"}`)
			.sort();
		expect(codes).toEqual(["1:-32601", "2:ok", "null:-32600", "null:-32700"]);
		expect(got.find((g) => g.id === 2)?.result.pid).toBe(process.pid);
	});

	test("oversized line split across chunks is rejected once", async () => {
		const d = await start();
		const c = await open(d.socketPath);
		for (let i = 0; i < 5; i++) c.sock.write("y".repeat(300 * 1024));
		c.sock.write('\n{"jsonrpc":"2.0","id":7,"method":"daemon.status"}\n');
		expect(await c.next()).toMatchObject({ id: null, error: { code: -32600 } });
		expect(await c.next()).toMatchObject({ id: 7 });
	});

	test("invalid request shapes, notifications and concurrent requests", async () => {
		const d = await start();
		const c = await open(d.socketPath);
		c.sock.write(
			'[1,2]\n{"jsonrpc":"1.0","id":3,"method":"x"}\n{"jsonrpc":"2.0","method":"daemon.status"}\n',
		);
		c.sock.write(
			'{"jsonrpc":"2.0","id":"a","method":"daemon.status"}\n{"jsonrpc":"2.0","id":"b","method":"tools.list"}\n',
		);
		const got = [
			await c.next(),
			await c.next(),
			await c.next(),
			await c.next(),
		];
		expect(got[0]?.error?.code).toBe(-32600);
		expect(got[1]?.error?.code).toBe(-32600);
		expect(
			got
				.map((g) => g.id)
				.filter((i) => typeof i === "string")
				.sort(),
		).toEqual(["a", "b"]);
	});

	test("client destroying mid-request does not hurt the daemon", async () => {
		const d = await start();
		const c = await open(d.socketPath);
		c.sock.write(
			'{"jsonrpc":"2.0","id":1,"method":"tools.list","params":{}}\n',
		);
		c.sock.destroy();
		const c2 = await open(d.socketPath);
		c2.sock.write('{"jsonrpc":"2.0","id":1,"method":"daemon.sta');
		c2.sock.destroy();
		const r = await rpc(d, "daemon.status", {});
		expect(r.result.pid).toBe(process.pid);
	});

	test("second daemon on same home is refused and first keeps working", async () => {
		const d = await start();
		await expect(startDaemon({ home, clock })).rejects.toBeInstanceOf(
			AlreadyRunning,
		);
		expect((await rpc(d, "daemon.status", {})).result.pid).toBe(process.pid);
		expect(existsSync(d.socketPath)).toBe(true);
	});

	test("stale lock and leftover socket do not block start", async () => {
		mkdirSync(join(home, "run"), { recursive: true });
		writeFileSync(join(home, "run", "houseviewd.lock"), "999999999");
		writeFileSync(join(home, "run", "houseviewd.sock"), "");
		const d = await startDaemon({ home, clock, isAlive: () => false });
		daemons.push(d);
		expect((await rpc(d, "daemon.status", {})).result.pid).toBe(process.pid);
	});

	test("recovery runs at start", async () => {
		mkdirSync(join(home, "state"), { recursive: true });
		const s = openStore();
		const job = s.enqueueJob({
			kind: "k",
			key: "k1",
			payload: {},
			maxAttempts: 2,
		});
		const { attempt } = s.startAttempt(job.id, {
			scopes: ["news"],
			ttlSec: 600,
		});
		s.setAttemptPid(attempt.id, 4242);
		s.close();
		const d = await startDaemon({ home, clock, isAlive: () => false });
		daemons.push(d);
		expect(d.recovered.staleAttempts).toEqual([attempt.id]);
		expect(d.recovered.requeuedJobs).toEqual([job.id]);
	});

	test("too-long socket path names the final socket path", async () => {
		const long = join(home, "a".repeat(100));
		const err = await startDaemon({ home: long, clock }).catch((e) => e);
		expect(err.message).toMatch(/socket path too long/);
		expect(err.message).toContain(join(long, "run", "houseviewd.sock"));
		expect(err.message).not.toContain(".hvd.");
		const limit = process.platform === "darwin" ? 103 : 107;
		expect(err.message).toContain(`> ${limit} bytes`);
		expect(err.message).toContain("HOUSEVIEW_HOME");
	});

	test("client names the too-long socket path instead of connect EINVAL", async () => {
		const long = join(home, "a".repeat(100));
		const err = (await clientRpc(long, "daemon.status").catch(
			(e) => e,
		)) as Error;
		expect(err.name).toBe("SocketPathTooLong");
		expect(err.message).toMatch(/socket path too long/);
		expect(err.message).toContain(join(long, "run", "houseviewd.sock"));
		expect(err.message).toContain("HOUSEVIEW_HOME");
	});

	test("final socket path exactly at the limit starts (temp name is shorter)", async () => {
		const limit = process.platform === "darwin" ? 103 : 107;
		const tail = Buffer.byteLength(join("x", "run", "houseviewd.sock")) - 1;
		const pad = limit - tail - Buffer.byteLength(home) - 1;
		expect(pad).toBeGreaterThan(0);
		const h = join(home, "p".repeat(pad));
		const d = await start(h);
		expect(Buffer.byteLength(d.socketPath)).toBe(limit);
		expect((await rpc(d, "daemon.status", {})).result.pid).toBe(process.pid);
		const tooLong = await startDaemon({ home: `${h}q`, clock }).catch((e) => e);
		expect(tooLong.message).toMatch(/socket path too long/);
	});

	test("state/ and logs/ are 0700 after start", async () => {
		mkdirSync(join(home, "state"), { recursive: true, mode: 0o755 });
		mkdirSync(join(home, "logs"), { recursive: true, mode: 0o755 });
		chmodSync(join(home, "state"), 0o755);
		chmodSync(join(home, "logs"), 0o755);
		await start();
		for (const dir of ["state", "logs", "run"])
			expect(statSync(join(home, dir)).mode & 0o777, dir).toBe(0o700);
	});

	test("daemon.stop replies then closes", async () => {
		const d = await start();
		const r = await rpc(d, "daemon.stop", {});
		expect(r.result).toEqual({ stopping: true, pid: process.pid });
		await d.closed;
		expect(existsSync(d.socketPath)).toBe(false);
		expect(existsSync(join(home, "run", "houseviewd.lock"))).toBe(false);
		const again = await start();
		expect((await rpc(again, "daemon.status", {})).result.pid).toBe(
			process.pid,
		);
	});

	test("outbox dispatcher runs handlers", async () => {
		mkdirSync(join(home, "state"), { recursive: true });
		const s = openStore();
		s.outboxPut("ping", "k1", { a: 1 });
		s.close();
		const seen: unknown[] = [];
		const d = await startDaemon({
			home,
			clock,
			handlers: { ping: async (row) => void seen.push(row.payload) },
		});
		daemons.push(d);
		await new Promise((r) => setTimeout(r, 1300));
		expect(seen).toEqual([{ a: 1 }]);
	});
});

describe("outbox dispatcher shutdown", () => {
	test("close() does not wait for a hung handler; its row is resent after restart", async () => {
		mkdirSync(join(home, "state"), { recursive: true });
		const s = openStore();
		s.outboxPut("ping", "k1", { a: 1 });
		s.close();
		let started!: () => void;
		const inHandler = new Promise<void>((r) => {
			started = r;
		});
		const d = await startDaemon({
			home,
			clock,
			handlers: {
				ping: () => {
					started();
					return new Promise(() => {}); // never settles
				},
			},
		});
		await inHandler;
		const t0 = Date.now();
		await d.close();
		expect(Date.now() - t0).toBeLessThan(1000);
		const seen: unknown[] = [];
		const again = await startDaemon({
			home,
			clock,
			handlers: { ping: async (row) => void seen.push(row.payload) },
		});
		daemons.push(again);
		expect(again.recovered.resetOutbox).toBe(1);
		await new Promise((r) => setTimeout(r, 1300));
		expect(seen).toEqual([{ a: 1 }]);
	});
});

describe("lock takeover race", () => {
	test("pid file rewritten before stale-socket unlink: loser aborts, foreign socket untouched", async () => {
		// The OS lock already refuses a real second daemon; this guards the pid re-check.
		mkdirSync(join(home, "run"), { recursive: true });
		const sock = join(home, "run", "houseviewd.sock");
		const fake = net.createServer((c) => c.end("winner"));
		await new Promise<void>((r) => fake.listen(sock, () => r()));
		try {
			await expect(
				startDaemon({
					home,
					clock,
					hooks: {
						afterLock: () =>
							writeFileSync(
								join(home, "run", "houseviewd.lock"),
								String(process.ppid),
							),
					},
				}),
			).rejects.toMatchObject({ name: "AlreadyRunning", pid: process.ppid });
			const reply = await new Promise<string>((resolve, reject) => {
				const c = net.connect(sock);
				c.on("data", (d) => resolve(d.toString()));
				c.on("error", reject);
			});
			expect(reply).toBe("winner");
		} finally {
			fake.close();
		}
	});

	test("lock stolen after listen: loser closes without touching the winner's socket or lock", async () => {
		mkdirSync(join(home, "run"), { recursive: true });
		const sock = join(home, "run", "houseviewd.sock");
		const lockPath = join(home, "run", "houseviewd.lock");
		let fake: net.Server | undefined;
		try {
			await expect(
				startDaemon({
					home,
					clock,
					hooks: {
						afterListen: () => {
							// A faster winner: takes the lock and rebinds the socket path.
							writeFileSync(lockPath, String(process.ppid));
							rmSync(sock, { force: true });
							fake = net.createServer((c) => c.end("winner"));
							fake.listen(sock);
						},
					},
				}),
			).rejects.toMatchObject({ name: "AlreadyRunning", pid: process.ppid });
			await new Promise((r) => setTimeout(r, 50));
			expect(existsSync(sock)).toBe(true);
			expect(readFileSync(lockPath, "utf8")).toBe(String(process.ppid));
			const reply = await new Promise<string>((resolve, reject) => {
				const c = net.connect(sock);
				c.on("data", (d) => resolve(d.toString()));
				c.on("error", reject);
			});
			expect(reply).toBe("winner");
		} finally {
			fake?.close();
		}
	});
});

describe("socket ownership", () => {
	test("startup failure never removes a foreign socket", async () => {
		mkdirSync(join(home, "run"), { recursive: true });
		const sock = join(home, "run", "houseviewd.sock");
		const fake = net.createServer((c) => c.end("winner"));
		await new Promise<void>((r) => fake.listen(sock, () => r()));
		try {
			await expect(
				startDaemon({
					home,
					clock,
					hooks: {
						afterListen: () => {
							throw new Error("boom");
						},
					},
				}),
			).rejects.toThrow("boom");
			expect(existsSync(sock)).toBe(true);
			expect(existsSync(join(home, "run", "houseviewd.lock"))).toBe(false);
			const reply = await new Promise<string>((resolve, reject) => {
				const c = net.connect(sock);
				c.on("data", (d) => resolve(d.toString()));
				c.on("error", reject);
			});
			expect(reply).toBe("winner");
			expect(statSync(join(home, "run")).mode & 0o777).toBe(0o700);
		} finally {
			fake.close();
		}
	});
});

describe("framing", () => {
	test("CRLF-terminated request", async () => {
		const d = await start();
		const c = await open(d.socketPath);
		c.sock.write('{"jsonrpc":"2.0","id":1,"method":"daemon.status"}\r\n');
		expect(await c.next()).toMatchObject({ id: 1 });
	});

	test("multibyte param split mid-character", async () => {
		const d = await start();
		const c = await open(d.socketPath);
		const buf = Buffer.from(
			`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools.call", params: { name: "中文工具", arguments: {} } })}\n`,
		);
		const cut = buf.indexOf(Buffer.from("中")) + 1; // mid-character
		c.sock.write(buf.subarray(0, cut));
		await new Promise((r) => setTimeout(r, 30));
		c.sock.write(buf.subarray(cut));
		const m = await c.next();
		expect(m).toMatchObject({ id: 9, error: { code: -32601 } });
		expect(m.error?.message).toContain("中文工具");
	});

	test("half-closed client still gets its reply", async () => {
		const d = await start();
		const c = await open(d.socketPath);
		c.sock.end('{"jsonrpc":"2.0","id":5,"method":"daemon.status"}\n');
		expect(await c.next()).toMatchObject({ id: 5 });
	});
});

describe("lock", () => {
	test("a lock file naming a live unrelated pid (reused after reboot) does not block start", async () => {
		mkdirSync(join(home, "run"), { recursive: true });
		const lockPath = join(home, "run", "houseviewd.lock");
		writeFileSync(lockPath, String(process.ppid)); // alive, but not a daemon
		const d = await start();
		expect((await rpc(d, "daemon.status", {})).result.pid).toBe(process.pid);
		expect(readFileSync(lockPath, "utf8")).toBe(String(process.pid));
	});

	test("held by a live process it refuses; once that process is killed it is free", async () => {
		mkdirSync(join(home, "run"), { recursive: true });
		const child = spawn(
			process.execPath,
			["--import", "tsx", HOLD_LOCK, home],
			{
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		try {
			await new Promise<void>((resolve, reject) => {
				child.stdout?.on("data", (d) => {
					if (String(d).includes("locked")) resolve();
				});
				child.on("exit", (c) => reject(new Error(`holder exited ${c}`)));
			});
			expect(() => acquireLock(home)).toThrow(
				expect.objectContaining({ name: "AlreadyRunning", pid: child.pid }),
			);
		} finally {
			const exited = new Promise((r) => child.once("exit", r));
			child.kill("SIGKILL");
			await exited;
		}
		// The holder's pid file is left behind, as after a crash or reboot.
		expect(existsSync(join(home, "run", "houseviewd.lock"))).toBe(true);
		const l = acquireLock(home);
		expect(l.pid).toBe(process.pid);
		l.release();
	}, 20_000);

	test("acquire, refuse, release only own file", () => {
		mkdirSync(join(home, "run"), { recursive: true });
		const l = acquireLock(home);
		expect(() => acquireLock(home)).toThrow(AlreadyRunning);
		const path = join(home, "run", "houseviewd.lock");
		writeFileSync(path, "1"); // someone else took over
		l.release();
		expect(existsSync(path)).toBe(true);
	});
});

describe("client rpc timeouts", () => {
	test("engine-backed tools wait for the engine's timeout plus 30 s, others 10 s", () => {
		expect(toolCallTimeoutMs("backtest_run")).toBe(150_000);
		expect(toolCallTimeoutMs("backtest_sweep")).toBe(330_000);
		expect(toolCallTimeoutMs("workflow_wait")).toBe(330_000);
		expect(toolCallTimeoutMs("series_search")).toBe(10_000);
		expect(toolCallTimeoutMs("constructor")).toBe(10_000);
	});

	describe("ref.resolve", () => {
		const firstNum = (
			v: unknown,
		): { value: unknown; ref: string } | undefined => {
			if (Array.isArray(v)) {
				for (const x of v) {
					const r = firstNum(x);
					if (r) return r;
				}
			} else if (v !== null && typeof v === "object") {
				const o = v as Record<string, unknown>;
				if (typeof o.ref === "string" && "value" in o)
					return o as { value: unknown; ref: string };
				for (const x of Object.values(o)) {
					const r = firstNum(x);
					if (r) return r;
				}
			}
			return undefined;
		};

		test("ref.resolve returns the value a tool reported", async () => {
			const built = await buildLedgerHome([["2026-07-10", "2026-07-20"]]);
			try {
				const d = await start(built.home);
				const r = await rpc(d, "tools.call", {
					name: "portfolio_get",
					arguments: { as_of: "2026-07-16T15:00:00Z" },
				});
				expect(r.error).toBeUndefined();
				const n = firstNum(r.result);
				if (!n) throw new Error("no {value, ref} in portfolio_get result");
				const res = await rpc(d, "ref.resolve", { ref: n.ref });
				expect(res.error).toBeUndefined();
				expect(res.result).toEqual({ value: n.value });
			} finally {
				for (const x of daemons.splice(0)) await x.close();
				rmSync(built.home, { recursive: true, force: true });
			}
		}, 120000);

		test("ref.resolve rejects a token", async () => {
			const d = await start();
			const store = openStore();
			const tok = store.issueToken({ scopes: ["news"], ttlSec: 600 });
			store.close();
			const r = await rpc(d, "ref.resolve", {
				token: tok,
				ref: "pos:2026-01-01:nope:VTI:units",
			});
			expect(r.error?.code).toBe(-32002);
		});

		test("ref.resolve unknown ref", async () => {
			const d = await start();
			const r = await rpc(d, "ref.resolve", {
				ref: "pos:2026-01-01:nope:VTI:units",
			});
			expect(r.error?.code).toBe(-32602);
			expect(r.error?.message).toMatch(/ref not found/);
			const bad = await rpc(d, "ref.resolve", { ref: "garbage" });
			expect(bad.error?.code).toBe(-32602);
		});
	});
});

describe("main-only groups and services", () => {
	test("token.issue refuses main-only groups with -32602", async () => {
		const d = await start();
		for (const scopes of [["config"], ["portfolio", "vault"]]) {
			const r = await rpc(d, "token.issue", { scopes, ttl_sec: 60 });
			expect(r.error?.code, JSON.stringify(scopes)).toBe(-32602);
			expect(r.error?.message).toMatch(/只给主 agent/);
		}
		const ok = await rpc(d, "token.issue", {
			scopes: ["records"],
			ttl_sec: 60,
		});
		expect(ok.result.token).toMatch(/^hvt_/);
	});

	test("a token tampered to carry config still cannot call config tools", async () => {
		const d = await start();
		const store = openStore();
		const tok = store.issueToken({ scopes: ["news"], ttlSec: 600 });
		const id = store.verifyToken(tok)?.id as string;
		store.close();
		const db = new Database(join(home, "state", "state.sqlite"));
		db.prepare("UPDATE tokens SET scopes=? WHERE id=?").run(
			JSON.stringify(["news", "config"]),
			id,
		);
		db.close();
		const r = await rpc(d, "tools.call", {
			token: tok,
			name: "config_show",
			arguments: {},
		});
		expect(r.error?.code).toBe(-32002);
		const l = await rpc(d, "tools.list", { token: tok });
		expect(l.result.tools.map((t: { name: string }) => t.name)).toEqual([
			"news_query",
		]);
		// The main agent reaches it.
		const main = await rpc(d, "tools.call", {
			name: "config_show",
			arguments: {},
		});
		expect(main.result.result.limits.value.monthly_usd).toBe(30);
	});

	test("the method table covers every RPC method and derives the main-only set", () => {
		expect(METHODS.map((m) => m.name).sort()).toEqual(
			Object.keys(zRpcParams).sort(),
		);
		expect(
			METHODS.filter((m) => m.mainOnly)
				.map((m) => m.name)
				.sort(),
		).toEqual([
			"daemon.status",
			"daemon.stop",
			"jobs.run",
			"ref.resolve",
			"selfcheck.live",
			"selfcheck.run",
			"token.issue",
			...Object.keys(zVaultRpcParams).sort(),
		]);
	});

	test("service modules start after listen, contribute outbox handlers and close before the store", async () => {
		mkdirSync(join(home, "state"), { recursive: true });
		const s = openStore();
		s.outboxPut("push", "k1", { a: 1 });
		s.close();
		const log: string[] = [];
		let svc: DaemonServices | undefined;
		const d = await startDaemon({
			home,
			clock,
			services: {
				push: (base) => {
					svc = base;
					return {
						start: () => {
							log.push(`start:${existsSync(base.runtime.socketPath)}`);
						},
						close: () => {
							// The store is still open while modules close.
							base.state.listJobs();
							log.push("close");
						},
						outboxHandlers: {
							push: async (row: OutboxRow) =>
								void log.push(JSON.stringify(row.payload)),
						},
					} as unknown as PushService;
				},
				scheduler: {
					start: () => void log.push("scheduler"),
					close: () => new Promise(() => {}), // hangs: must not block shutdown
				} as unknown as Scheduler,
			},
			moduleCloseTimeoutMs: 100,
		});
		daemons.push(d);
		expect(log).toEqual(["start:true", "scheduler"]);
		expect(svc?.ctx.services).toBe(svc);
		await new Promise((r) => setTimeout(r, 1300));
		expect(log).toContain('{"a":1}');
		await d.close();
		expect(log.at(-1)).toBe("close");
	});

	test("a module that fails to start fails startup and releases the lock", async () => {
		await expect(
			startDaemon({
				home,
				clock,
				services: {
					config: {
						start: () => {
							throw new Error("bad config");
						},
					} as unknown as ConfigService,
				},
			}),
		).rejects.toThrow("bad config");
		const d = await start();
		expect((await rpc(d, "daemon.status", {})).result.pid).toBe(process.pid);
	});
});
