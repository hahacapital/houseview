import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
	DataEngine,
	DataEngineError,
	DataEngineUnavailable,
	DEADLINE_MARGIN_MS,
	defaultCommand,
	ENGINE_TOOL_MARGIN_MS,
	installMarkerPath,
	isInstalled,
	sanitizedEnv,
	writeInstallMarker,
} from "../src/index.js";
import {
	offlineEnv,
	REAL_ENGINE,
	realEngineGate,
	requireRealEngine,
} from "./support/real-engine.js";

const fake = join(
	dirname(fileURLToPath(import.meta.url)),
	"support",
	"fake-engine.mjs",
);
const engines: DataEngine[] = [];
const mk = (o: Partial<ConstructorParameters<typeof DataEngine>[0]> = {}) => {
	const e = new DataEngine({
		dbPath: "x",
		command: [process.execPath, fake],
		restartBackoffMs: () => 0,
		...o,
	});
	engines.push(e);
	return e;
};
afterEach(async () => {
	await Promise.all(engines.splice(0).map((e) => e.close()));
});

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("DataEngine supervisor", () => {
	it("matches responses to requests", async () => {
		const e = mk();
		const r = await Promise.all([
			e.call("slow", { ms: 150, n: 1 }),
			e.call("slow", { ms: 50, n: 2 }),
			e.call("echo", { n: 3 }),
		]);
		expect(r).toEqual([{ ms: 150, n: 1 }, { ms: 50, n: 2 }, { n: 3 }]);
	});

	it("reuses one process across calls", async () => {
		const e = mk();
		expect(await e.call("pid", {})).toBe(await e.call("pid", {}));
	});

	it("maps JSON-RPC errors to DataEngineError", async () => {
		const e = mk();
		const err = await e.call("err", {}).catch((x) => x);
		expect(err).toBeInstanceOf(DataEngineError);
		expect(err).toMatchObject({ code: -32602, message: "bad rule" });
		expect(await e.call("echo", { ok: 1 })).toEqual({ ok: 1 }); // process still usable
	});

	it("times out, kills, fails all in flight, and restarts on the next call", async () => {
		const e = mk({ timeoutMs: 300 });
		const first = (await e.call("pid", {})) as number;
		const hung = e.call("hang", {});
		const other = e.call("slow", { ms: 5000 });
		const results = await Promise.allSettled([hung, other]);
		for (const r of results) {
			expect(r.status).toBe("rejected");
			expect((r as PromiseRejectedResult).reason).toBeInstanceOf(
				DataEngineUnavailable,
			);
			expect((r as PromiseRejectedResult).reason.reason).toBe("超时");
		}
		await sleep(50);
		expect(alive(first)).toBe(false);
		const second = (await e.call("pid", {})) as number;
		expect(second).not.toBe(first);
	});

	it("uses a longer timeout for backtest_sweep via the per-method map", async () => {
		const e = mk({ timeoutMs: 100, timeouts: { slow: 1000 } });
		expect(await e.call("slow", { ms: 300 })).toEqual({ ms: 300 });
	});

	it("fails pending requests when the process crashes, then recovers", async () => {
		const e = mk();
		const p = e.call("crash", {});
		await expect(p).rejects.toMatchObject({
			name: "DataEngineUnavailable",
			reason: "进程退出",
		});
		expect(await e.call("echo", { a: 1 })).toEqual({ a: 1 });
	});

	it("treats a non-JSON stdout line as a protocol error and kills the process", async () => {
		const e = mk();
		const pid = (await e.call("pid", {})) as number;
		await expect(e.call("garbage", {})).rejects.toBeInstanceOf(
			DataEngineUnavailable,
		);
		await sleep(50);
		expect(alive(pid)).toBe(false);
		expect(await e.call("echo", 1)).toBe(1);
	});

	it("fails fast while the restart backoff window is open", async () => {
		const e = mk({ restartBackoffMs: () => 400 });
		await expect(e.call("crash", {})).rejects.toBeInstanceOf(
			DataEngineUnavailable,
		);
		await expect(e.call("echo", 1)).rejects.toMatchObject({
			reason: "正在重启，请稍后再试（上次：进程退出）",
		});
		await sleep(450);
		expect(await e.call("echo", 1)).toBe(1);
	});

	it("keeps only the last 200 stderr lines", async () => {
		const e = mk();
		for (let i = 0; i < 150; i++) await e.call("noise", {});
		const tail = e.stderrTail();
		expect(tail).toHaveLength(200);
		expect(tail.at(-1)).toBe("line2");
	});

	it("close() leaves no process and rejects later calls", async () => {
		const e = mk();
		const pid = (await e.call("pid", {})) as number;
		await e.close();
		expect(alive(pid)).toBe(false);
		await expect(e.call("echo", 1)).rejects.toBeInstanceOf(
			DataEngineUnavailable,
		);
	});

	it("close() kills an engine that ignores stdin EOF", async () => {
		const e = mk({
			command: [
				process.execPath,
				"-e",
				"process.stdin.resume();setInterval(()=>{},1000)",
			],
		});
		void e.call("x", {}).catch(() => {});
		await sleep(200);
		const pid = e.pid as number;
		expect(alive(pid)).toBe(true);
		await e.close();
		expect(alive(pid)).toBe(false);
	}, 10_000);

	it("handles a large response line", async () => {
		const e = mk();
		const r = (await e.call("big", { n: 3_000_000 })) as string;
		expect(r).toHaveLength(3_000_000);
	});

	it("passes only an allowlist of variables to the child", () => {
		const env = sanitizedEnv({
			PATH: "/bin",
			HOME: "/h",
			USER: "u",
			LOGNAME: "u",
			SHELL: "/bin/sh",
			LANG: "C.UTF-8",
			LC_ALL: "C",
			LC_CTYPE: "C",
			TZ: "UTC",
			TMPDIR: "/t",
			TEMP: "/t",
			TMP: "/t",
			XDG_CACHE_HOME: "/x",
			SYSTEMROOT: "C:\\Windows",
			ComSpec: "cmd.exe",
			UV_CACHE_DIR: "/c",
			UV_KEYRING_PROVIDER: "subprocess",
			UV_OFFLINE: "1",
			UV_PUBLISH_TOKEN: "t",
			UV_INDEX_X_PASSWORD: "p",
			UV_X_KEY: "k",
			UV_X_SECRET: "s",
			PGPASSWORD: "p",
			DATABASE_URL: "postgres://u:p@h/db",
			FOO_PASSPHRASE: "p",
			ANTHROPIC_API_KEY: "a",
			OPENAI_API_KEY: "b",
			GITHUB_TOKEN: "c",
			FOO_SECRET: "d",
			FRED_API_KEY: "e",
			NODE_OPTIONS: "--require x",
			HTTPS_PROXY: "http://u:p@proxy",
			SSL_CERT_FILE: "/ca.pem",
			SSL_CERT_DIR: "/ca",
			REQUESTS_CA_BUNDLE: "/ca.pem",
			NODE_EXTRA_CA_CERTS: "/ca.pem",
			AWS_SECRET_ACCESS_KEY: "y",
		});
		expect(Object.keys(env).sort()).toEqual(
			[
				"ComSpec",
				"HOME",
				"LANG",
				"LC_ALL",
				"LC_CTYPE",
				"LOGNAME",
				"NODE_EXTRA_CA_CERTS",
				"PATH",
				"REQUESTS_CA_BUNDLE",
				"SHELL",
				"SSL_CERT_DIR",
				"SSL_CERT_FILE",
				"SYSTEMROOT",
				"TEMP",
				"TMP",
				"TMPDIR",
				"TZ",
				"USER",
				"UV_CACHE_DIR",
				"UV_KEYRING_PROVIDER",
				"UV_OFFLINE",
				"XDG_CACHE_HOME",
			].sort(),
		);
	});

	it("keeps CA certificate variables and drops other secrets", () => {
		expect(
			sanitizedEnv({ SSL_CERT_FILE: "/x", AWS_SECRET_ACCESS_KEY: "y" }),
		).toEqual({ SSL_CERT_FILE: "/x" });
	});

	describe("default command", () => {
		let home: string;
		let de: string;
		beforeEach(() => {
			home = mkdtempSync(join(tmpdir(), "hv-de-"));
			de = mkdtempSync(join(tmpdir(), "hv-de-src-"));
			writeFileSync(join(de, "uv.lock"), "lock v1\n");
			writeFileSync(join(de, "pyproject.toml"), "[project]\n");
		});
		afterEach(() => {
			for (const d of [home, de]) rmSync(d, { recursive: true, force: true });
		});
		const locate = () => de;

		it("resolves dependencies at run time when there is no install marker", () => {
			const cmd = defaultCommand("/db", locate, home);
			expect(cmd).not.toContain("--no-sync");
			expect(cmd).not.toContain("--offline");
			expect(defaultCommand("/db", locate)).toEqual(cmd);
		});

		it("runs offline without syncing once the marker matches the lock", () => {
			writeInstallMarker(home, de);
			expect(isInstalled(home, de)).toBe(true);
			expect(defaultCommand("/db", locate, home)).toEqual([
				"uv",
				"run",
				"--project",
				de,
				"--frozen",
				"--no-sync",
				"--offline",
				"--quiet",
				"python",
				"-m",
				"houseview_dataengine",
				"--db",
				"/db",
			]);
		});

		it("syncs again when the marker is empty or the lock changed", () => {
			mkdirSync(join(home, "runtime"));
			writeFileSync(installMarkerPath(home), "");
			expect(defaultCommand("/db", locate, home)).not.toContain("--offline");
			writeInstallMarker(home, de);
			writeFileSync(join(de, "uv.lock"), "lock v2\n");
			expect(isInstalled(home, de)).toBe(false);
			expect(defaultCommand("/db", locate, home)).not.toContain("--offline");
		});

		it("writes the marker after an online launch answers, then launches offline", async () => {
			// A fake `uv` on PATH that logs its arguments and runs the fake engine.
			const bin = join(home, "bin");
			mkdirSync(bin);
			const log = join(home, "uv-args.log");
			writeFileSync(
				join(bin, "uv"),
				`#!/bin/sh\necho "$*" >> '${log}'\nexec '${process.execPath}' '${fake}'\n`,
				{ mode: 0o755 },
			);
			const env = { PATH: `${bin}:${process.env.PATH}` };
			const first = mk({ command: undefined, locateDir: locate, home, env });
			await first.call("echo", { n: 1 });
			expect(isInstalled(home, de)).toBe(true);
			await first.close();
			const second = mk({ command: undefined, locateDir: locate, home, env });
			await second.call("echo", { n: 2 });
			const runs = readFileSync(log, "utf8").trim().split("\n");
			expect(runs).toHaveLength(2);
			expect(runs[0]).not.toContain("--offline");
			expect(runs[1]).toContain("--no-sync --offline");
		});
	});

	it("spawns the child with the sanitized base environment", async () => {
		const e = mk({
			env: { PATH: process.env.PATH, UV_OFFLINE: "1", PGPASSWORD: "p" },
		});
		const env = (await e.call("env", {})) as Record<string, string>;
		expect(env.UV_OFFLINE).toBe("1");
		expect(env.PGPASSWORD).toBeUndefined();
	});

	it("does not charge queue wait to a request's timeout", async () => {
		const e = mk({
			timeouts: { slowseq: 2000, quick: 300 },
			command: [process.execPath, fake, "sequential"],
		});
		const [a, b] = await Promise.all([
			e.call("slowseq", { ms: 600 }),
			e.call("quick", { ms: 0 }),
		]);
		expect(a).toEqual({ ms: 600 });
		expect(b).toEqual({ ms: 0 });
	});

	it("fails a queued call at its overall deadline without sending it", async () => {
		const e = mk({
			timeouts: { slowseq: 2000, quick: 100 },
			deadlineMarginMs: 100,
			command: [process.execPath, fake, "sequential"],
		});
		const pid = await e.call("pid", {});
		const t0 = Date.now();
		const a = e.call("slowseq", { ms: 600 });
		const b = e.call("quick", { ms: 0 }).catch((x) => x);
		const err = (await b) as DataEngineUnavailable;
		expect(err).toBeInstanceOf(DataEngineUnavailable);
		expect(err.reason).toBe("排队超时");
		expect(Date.now() - t0).toBeLessThan(500); // did not wait for the running call
		expect(await a).toEqual({ ms: 600 });
		expect(await e.call("pid", {})).toBe(pid); // never sent, so no stray reply
	});

	it("rejects an in-flight call at its deadline but keeps the engine running it", async () => {
		const e = mk({
			timeouts: { slowseq: 2000, quick: 800 },
			deadlineMarginMs: 0,
			command: [process.execPath, fake, "sequential"],
		});
		const pid = await e.call("pid", {});
		const a = e.call("slowseq", { ms: 500 });
		// Starts at ~500 ms, finishes at ~1100 ms; its deadline is 800 ms after the call.
		const b = e.call("quick", { ms: 600 }).catch((x) => x);
		expect(await a).toEqual({ ms: 500 });
		const err = (await b) as DataEngineUnavailable;
		expect(err).toBeInstanceOf(DataEngineUnavailable);
		expect(err.reason).toBe("超时");
		// Its late reply is dropped quietly and the process is kept.
		expect(await e.call("echo", { n: 1 })).toEqual({ n: 1 });
		expect(await e.call("pid", {})).toBe(pid);
	});

	it("sends one request at a time, the next after the previous reply", async () => {
		const e = mk(); // this fake would answer concurrently if sent everything at once
		const order: number[] = [];
		await Promise.all([
			e.call("slow", { ms: 150, n: 1 }).then(() => order.push(1)),
			e.call("slow", { ms: 50, n: 2 }).then(() => order.push(2)),
		]);
		expect(order).toEqual([1, 2]);
	});

	it("keeps the overall deadline margin below the client's wait margin", () => {
		expect(DEADLINE_MARGIN_MS).toBeGreaterThan(0);
		expect(DEADLINE_MARGIN_MS).toBeLessThan(ENGINE_TOOL_MARGIN_MS);
	});

	it("still times out a head request that is itself too slow", async () => {
		const e = mk({
			timeouts: { slowseq: 200 },
			command: [process.execPath, fake, "sequential"],
		});
		await expect(e.call("slowseq", { ms: 3000 })).rejects.toMatchObject({
			reason: "超时",
		});
	});

	it("does not throw from the constructor when dataengine/ cannot be found", async () => {
		const e = new DataEngine({
			dbPath: "x",
			locateDir: () => {
				throw new Error("cannot locate dataengine/");
			},
		});
		engines.push(e);
		await expect(e.call("ping", {})).rejects.toMatchObject({
			name: "DataEngineUnavailable",
			reason: "无法启动",
		});
	});

	it("rejects an oversized request locally without starting the process", async () => {
		const e = mk();
		const err = await e
			.call("echo", { s: "x".repeat(1024 * 1024) })
			.catch((x) => x);
		expect(err).toBeInstanceOf(DataEngineError);
		expect(err).toMatchObject({ code: -32602, message: "请求太大" });
		expect(e.pid).toBeUndefined();
	});

	it("ignores unknown ids after close() starts and still exits cleanly", async () => {
		const e = mk({
			command: [
				process.execPath,
				"-e",
				"process.stdin.on('end',()=>{console.log(JSON.stringify({jsonrpc:'2.0',id:999,result:1}));setTimeout(()=>process.exit(0),300)});process.stdin.resume()",
			],
		});
		void e.call("x", {}).catch(() => {});
		await sleep(200);
		const pid = e.pid as number;
		const t0 = Date.now();
		await e.close();
		expect(Date.now() - t0).toBeGreaterThanOrEqual(250); // not killed early by the stray id
		expect(alive(pid)).toBe(false);
	});

	it("uses 300 s for backtest_sweep and 120 s for everything else by default", () => {
		const e = mk();
		expect(e.timeoutFor("backtest_sweep")).toBe(300_000);
		expect(e.timeoutFor("backtest_run")).toBe(120_000);
		expect(e.timeoutFor("signals_eval")).toBe(120_000);
		expect(e.timeoutFor("ping")).toBe(120_000);
	});
});

describe("real-engine test gate", () => {
	it("skips when the engine is missing, fails instead under HOUSEVIEW_REQUIRE_UV=1", () => {
		expect(realEngineGate(null, {})).toEqual({ skip: false, error: null });
		expect(realEngineGate("uv is not on PATH", {})).toEqual({
			skip: true,
			error: null,
		});
		const g = realEngineGate("uv is not on PATH", {
			HOUSEVIEW_REQUIRE_UV: "1",
		});
		expect(g.skip).toBe(false);
		expect(g.error).toContain("uv is not on PATH");
		expect(offlineEnv({ A: "b" })).toEqual({ A: "b", UV_OFFLINE: "1" });
	});
});

describe.skipIf(REAL_ENGINE.skip)("real DataEngine", () => {
	beforeAll(requireRealEngine);
	it("answers ping", async () => {
		const e = new DataEngine({ dbPath: "/nonexistent.db", env: offlineEnv() });
		engines.push(e);
		const r = (await e.call("ping", {})) as { version: string };
		expect(typeof r.version).toBe("string");
		const pid = e.pid as number;
		await e.close();
		expect(alive(pid)).toBe(false);
	}, 60_000);
});
