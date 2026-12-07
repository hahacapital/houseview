import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

const main = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"src",
	"main.ts",
);
let home: string;
/**
 * Each call starts tsx, which transpiles the CLI: several seconds under heavy load, and
 * the lifecycle test makes ~17 of them. These limits only end a run that has hung.
 */
const CALL_MS = 120_000;

function hv(...args: string[]) {
	const r = spawnSync(
		process.execPath,
		[...process.execArgv, "--import", "tsx", main, ...args],
		{
			env: { ...process.env, HOUSEVIEW_HOME: home },
			encoding: "utf8",
			timeout: CALL_MS,
		},
	);
	return { code: r.status, out: r.stdout, err: r.stderr };
}

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "hv-c-"));
});

afterAll(() => {
	try {
		const pid = Number(
			readFileSync(join(home, "run", "houseviewd.lock"), "utf8"),
		);
		if (pid > 0) process.kill(pid, "SIGKILL");
	} catch {
		/* already stopped */
	}
	rmSync(home, { recursive: true, force: true });
});

test("daemon lifecycle, tool call and token scoping", {
	timeout: 900_000,
}, () => {
	expect(hv("daemon", "status").code).toBe(1);

	const start = hv("daemon", "start");
	expect(start.code, start.err).toBe(0);
	expect(start.out).toMatch(/\d+/);
	expect(hv("daemon", "status").code).toBe(0);

	const call = hv("tool", "call", "portfolio_get");
	expect(call.code, call.err).toBe(0);
	expect(JSON.parse(call.out).holdings).toEqual([]);

	// jobs run: an in-process job succeeds with no rules; bad input fails cleanly.
	const job = hv("jobs", "run", "rules.eval");
	expect(job.code, job.err).toBe(0);
	expect(JSON.parse(job.out)).toMatchObject({ status: "succeeded" });
	expect(hv("jobs", "run", "no.such.kind").code).toBe(1);
	const badArgs = hv("jobs", "run", "rules.eval", "--args", "[1]");
	expect(badArgs.code).toBe(1);

	const tok = hv("token", "issue", "--scopes", "news");
	expect(tok.code, tok.err).toBe(0);
	const token = tok.out.trim();
	expect(token).toMatch(/^hvt_/);
	const denied = hv("tool", "call", "portfolio_get", "--token", token);
	expect(denied.code).not.toBe(0);
	expect(denied.err).toContain("-32002");

	const again = hv("daemon", "start");
	expect(again.code).toBe(0);
	expect(again.out).toContain("already running");

	const stop = hv("daemon", "stop");
	expect(stop.code, stop.err).toBe(0);
	expect(hv("daemon", "status").code).toBe(1);
	// stop returned only after the old process exited, so a restart is clean.
	const pid1 = Number(start.out.trim());
	expect(() => process.kill(pid1, 0)).toThrow();
	const restart = hv("daemon", "start");
	expect(restart.code, restart.err).toBe(0);
	expect(restart.out).not.toContain("already running");
	expect(Number(restart.out.trim())).not.toBe(pid1);
	const stop2 = hv("daemon", "stop");
	expect(stop2.code, stop2.err).toBe(0);
	expect(() => process.kill(Number(restart.out.trim()), 0)).toThrow();
});

test("daemon run refuses a state.sqlite from a newer houseview", {
	timeout: 150_000,
}, () => {
	const newer = mkdtempSync(join(tmpdir(), "hv-c-"));
	try {
		mkdirSync(join(newer, "state"), { recursive: true });
		const db = new DatabaseSync(join(newer, "state", "state.sqlite"));
		db.exec("CREATE TABLE meta(schema_version INTEGER NOT NULL)");
		db.exec("INSERT INTO meta VALUES (99)");
		db.close();
		const r = spawnSync(
			process.execPath,
			[...process.execArgv, "--import", "tsx", main, "daemon", "run"],
			{
				env: { ...process.env, HOUSEVIEW_HOME: newer },
				encoding: "utf8",
				timeout: CALL_MS,
			},
		);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(
			"数据目录来自更新版本的 Houseview（schema 99），请升级",
		);
		expect(r.stderr).not.toContain("    at ");
	} finally {
		rmSync(newer, { recursive: true, force: true });
	}
});

test("a foreground daemon exits 0 on daemon stop (no service-manager restart)", {
	timeout: 600_000,
}, async () => {
	// The unit restarts only on failure (Restart=on-failure, launchd
	// KeepAlive SuccessfulExit=false), so a stopped daemon must exit 0.
	const h = mkdtempSync(join(tmpdir(), "hv-c-"));
	const child = spawn(
		process.execPath,
		[...process.execArgv, "--import", "tsx", main, "daemon", "run"],
		{ env: { ...process.env, HOUSEVIEW_HOME: h }, stdio: "ignore" },
	);
	const exited = new Promise<number | null>((r) => child.on("exit", r));
	const prev = home;
	home = h;
	try {
		const deadline = Date.now() + 240_000;
		while (hv("daemon", "status").code !== 0) {
			if (Date.now() > deadline) throw new Error("daemon did not start");
			await new Promise((r) => setTimeout(r, 200));
		}
		// Async, so this process reaps the exiting child (spawnSync would
		// block the loop and leave a zombie that still answers kill(pid, 0)).
		const stop = spawn(
			process.execPath,
			[...process.execArgv, "--import", "tsx", main, "daemon", "stop"],
			{ env: { ...process.env, HOUSEVIEW_HOME: h }, stdio: "ignore" },
		);
		const [code, stopCode] = await Promise.all([
			exited,
			new Promise<number | null>((r) => stop.on("exit", r)),
		]);
		expect(stopCode).toBe(0);
		expect(code).toBe(0);
	} finally {
		home = prev;
		child.kill("SIGKILL");
		rmSync(h, { recursive: true, force: true });
	}
});
