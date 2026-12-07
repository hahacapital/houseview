import { type ChildProcess, spawn } from "node:child_process";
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
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcError, rpc, StateStore } from "@houseview/core";
import { DateTime } from "luxon";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
	FAKE_SECRET,
	filesContaining,
} from "../../core/test/support/secret-grep.js";
import { FakeTelegram } from "./support/fake-telegram.js";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");
const FAKE_CLAUDE = join(
	here,
	"..",
	"..",
	"core",
	"test",
	"fixtures",
	"fake-claude.mjs",
);
const RESENT = "↻ 重发（可能重复）";
/**
 * Every daemon start transpiles the CLI and core through tsx and runs the startup
 * self-check: a few seconds on an idle machine, ~15 s at load 18, more under heavier
 * load. These limits only end a run that is really stuck; no assertion depends on them.
 */
const START_MS = 240_000;
/** Bound on waiting for the daemon to do something (run a job, send a message). */
const WAIT_MS = 120_000;
const CHAT = "4242";

interface Status {
	pid: number;
	recovered: {
		staleAttempts: string[];
		killedAttempts?: string[];
		requeuedJobs: string[];
		failedJobs: string[];
		resetOutbox: number;
		resetInbox: number;
	};
	selfcheck?: { ok: boolean };
}

/** One daemon home with its fake Telegram, fake claude and the daemon process. */
interface Drill {
	home: string;
	bin: string;
	tg: FakeTelegram;
	child: ChildProcess | null;
	stderr: string;
}

const drills: Drill[] = [];

/**
 * A fresh HOUSEVIEW_HOME bound to a fake Telegram chat, with `claude` on PATH
 * being fake-claude.mjs under the given FAKE_* variables.
 */
async function newDrill(
	fake: Record<string, string> = {},
	config: Record<string, string> = {},
): Promise<Drill> {
	const home = mkdtempSync(join(tmpdir(), "hv-drill-"));
	const bin = mkdtempSync(join(tmpdir(), "hv-drill-bin-"));
	mkdirSync(join(home, "config"), { recursive: true });
	writeFileSync(
		join(home, "config", "push.yaml"),
		`version: 1\nchannels:\n  telegram:\n    vault_entry: telegram_bot\n    chat_id: "${CHAT}"\n`,
	);
	for (const [f, text] of Object.entries(config))
		writeFileSync(join(home, "config", `${f}.yaml`), text);
	const env = { FAKE_ROUND_FILE: join(bin, "round"), ...fake };
	const exports = Object.entries(env).map(([k, v]) => {
		if (v.includes("'")) throw new Error(`no ' in ${k}`);
		return `export ${k}='${v}'`;
	});
	writeFileSync(
		join(bin, "claude"),
		[
			"#!/bin/sh",
			...exports,
			`exec "${process.execPath}" "${FAKE_CLAUDE}" "$@"`,
			"",
		].join("\n"),
	);
	chmodSync(join(bin, "claude"), 0o755);
	const tg = await new FakeTelegram().start();
	const d: Drill = { home, bin, tg, child: null, stderr: "" };
	drills.push(d);
	return d;
}

/** Starts `houseview daemon run`; with `crashAt`, the crash seam is armed. */
function launch(d: Drill, crashAt?: string): ChildProcess {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOUSEVIEW_HOME: d.home,
		PATH: `${d.bin}:${process.env.PATH ?? ""}`,
		TELEGRAM_API_BASE: d.tg.url,
		TELEGRAM_BOT_TOKEN: FAKE_SECRET,
		NODE_ENV: "test",
	};
	delete env.HOUSEVIEW_TEST_CRASH_AT;
	if (crashAt) env.HOUSEVIEW_TEST_CRASH_AT = crashAt;
	const c = spawn(
		process.execPath,
		[...process.execArgv, "--import", "tsx", main, "daemon", "run"],
		{ env, stdio: ["ignore", "ignore", "pipe"] },
	);
	d.child = c;
	d.stderr = "";
	c.stderr?.on("data", (b: Buffer) => {
		d.stderr += b.toString();
	});
	return c;
}

/** Waits until the daemon answers and its startup self-check is done. */
async function ready(d: Drill): Promise<Status> {
	const c = d.child as ChildProcess;
	const deadline = Date.now() + START_MS;
	while (Date.now() < deadline) {
		if (c.exitCode !== null || c.signalCode !== null)
			throw new Error(`daemon exited during start: ${d.stderr.slice(-1500)}`);
		try {
			const st = (await rpc(d.home, "daemon.status")) as Status;
			if (st.selfcheck !== undefined) {
				expect(st.selfcheck.ok, d.stderr.slice(-1500)).toBe(true);
				return st;
			}
		} catch {
			/* not up yet */
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	throw new Error(`daemon did not come up: ${d.stderr.slice(-1500)}`);
}

async function up(d: Drill, crashAt?: string): Promise<Status> {
	launch(d, crashAt);
	return ready(d);
}

/** Waits for the daemon to die by its own crash seam (SIGKILL). */
async function crashed(d: Drill): Promise<void> {
	const c = d.child as ChildProcess;
	if (c.exitCode === null && c.signalCode === null)
		await Promise.race([
			new Promise((r) => c.once("exit", r)),
			new Promise((_, reject) =>
				setTimeout(
					() => reject(new Error(`no crash: ${d.stderr.slice(-1500)}`)),
					START_MS,
				),
			),
		]);
	expect(c.signalCode).toBe("SIGKILL");
	d.child = null;
}

/** kill -9 from outside. */
async function sigkill(d: Drill): Promise<void> {
	const c = d.child;
	if (!c) return;
	if (c.exitCode === null && c.signalCode === null) {
		const exited = new Promise((r) => c.once("exit", r));
		c.kill("SIGKILL");
		await exited;
	}
	d.child = null;
}

function store(d: Drill): StateStore {
	return new StateStore(join(d.home, "state", "state.sqlite"), () =>
		DateTime.utc(),
	);
}

/** Reads the state database (safe while the daemon runs: WAL, reads only). */
function peek<T>(d: Drill, fn: (s: StateStore) => T): T {
	const s = store(d);
	try {
		return fn(s);
	} finally {
		s.close();
	}
}

async function until<T>(
	what: string,
	fn: () => T | undefined | null | false,
	ms = WAIT_MS,
): Promise<T> {
	const deadline = Date.now() + ms;
	for (;;) {
		const v = fn();
		if (v) return v;
		if (Date.now() > deadline) throw new Error(`timed out waiting: ${what}`);
		await new Promise((r) => setTimeout(r, 100));
	}
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** `YYYY-MM-DDTHH:MM:SSZ`, `minutes` ago. */
const utcAgo = (minutes: number) =>
	DateTime.utc()
		.minus({ minutes })
		.startOf("second")
		.toISO({ suppressMilliseconds: true }) as string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A manual brief through jobs.run; the call itself dies with the daemon. */
function runBrief(d: Drill): void {
	void rpc(d.home, "jobs.run", { kind: "brief" }, { timeoutMs: 120_000 }).catch(
		() => undefined,
	);
}

function briefJobs(d: Drill) {
	return peek(d, (s) => s.listJobs().filter((j) => j.kind === "brief"));
}

/**
 * Waits until every push is recorded as done. Telegram having the message is not enough
 * before a kill: a daemon killed between the send and that record resends it on restart
 * (by design, marked as a possible duplicate), which a "sent once" check would count.
 */
function pushesDone(d: Drill): Promise<true> {
	return until("push recorded", () =>
		peek(d, (s) => s.outboxList("push").every((r) => r.status === "done")),
	);
}

/** Plan J2: the fake secret is nowhere under HOUSEVIEW_HOME nor in what Telegram got. */
function noSecret(d: Drill): void {
	expect(filesContaining(d.home, FAKE_SECRET)).toEqual([]);
	for (const m of d.tg.received) expect(m.text).not.toContain(FAKE_SECRET);
}

/** A brief output; `n` numbers written without a ref fail the provenance check. */
const brief = (body: string) => ({
	headline: "持仓简报",
	items: [{ title: "持仓", body, importance: 3, claims: [] }],
});

afterEach(async () => {
	for (const d of drills.splice(0)) {
		await sigkill(d);
		try {
			const pid = Number(
				readFileSync(join(d.home, "run", "houseviewd.lock"), "utf8"),
			);
			if (pid > 0 && pid !== process.pid) process.kill(pid, "SIGKILL");
		} catch {
			/* already stopped */
		}
		await d.tg.close();
		rmSync(d.home, { recursive: true, force: true });
		rmSync(d.bin, { recursive: true, force: true });
	}
});

// Up to four daemon starts per test (START_MS each at worst): the limit is a backstop.
describe("crash drill (plan 2, plan 6 J2)", { timeout: 1_200_000 }, () => {
	let home: string;
	let child: ChildProcess | null = null;
	let stderrBuf = "";
	const stderrTail = () => stderrBuf.slice(-1500);

	function openStore(): StateStore {
		return new StateStore(join(home, "state", "state.sqlite"), () =>
			DateTime.utc(),
		);
	}

	async function startDaemon(): Promise<Status> {
		const c = spawn(
			process.execPath,
			[...process.execArgv, "--import", "tsx", main, "daemon", "run"],
			{
				env: { ...process.env, HOUSEVIEW_HOME: home },
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		child = c;
		stderrBuf = "";
		c.stderr?.on("data", (d: Buffer) => {
			stderrBuf += d.toString();
		});
		const deadline = Date.now() + START_MS;
		while (Date.now() < deadline) {
			if (c.exitCode !== null)
				throw new Error(`daemon exited during start: ${stderrTail()}`);
			try {
				const st = (await rpc(home, "daemon.status")) as Status;
				// up means the startup self-check is done too
				if (st.selfcheck !== undefined) return st;
			} catch {
				/* not up yet */
			}
			await new Promise((r) => setTimeout(r, 150));
		}
		throw new Error(`daemon did not come up: ${stderrTail()}`);
	}

	async function kill9(): Promise<void> {
		const c = child;
		if (!c) return;
		const exited = new Promise((r) => c.once("exit", r));
		c.kill("SIGKILL");
		await exited;
		child = null;
	}

	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), "hv-drill-"));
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
		child?.kill("SIGKILL");
		rmSync(home, { recursive: true, force: true });
	});

	test("SIGKILL then restart recovers state and is idempotent", async () => {
		// 1. first run, an unbound token works
		const first = await startDaemon();
		expect(first.recovered.staleAttempts).toEqual([]);
		const { token: freeToken } = (await rpc(home, "token.issue", {
			scopes: ["portfolio"],
			ttl_sec: 3600,
		})) as { token: string };
		const call = (token: string) =>
			rpc(home, "tools.call", { token, name: "portfolio_get", arguments: {} });
		await expect(call(freeToken)).resolves.toBeTruthy();

		// 2. kill -9, then seed the database while the daemon is dead
		await kill9();
		// a pid of a child that has exited and been reaped
		const deadPid = await new Promise<number>((resolve, reject) => {
			const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
			p.once("error", reject);
			p.once("exit", () => resolve(p.pid as number));
		});

		const store = openStore();
		let attemptId: string;
		let attemptToken: string;
		let jobId: string;
		let sendingId: number;
		let doneId: number;
		let inboxId: number;
		try {
			const job = store.enqueueJob({
				kind: "drill",
				key: "drill-job",
				payload: {},
				maxAttempts: 3,
			});
			jobId = job.id;
			const started = store.startAttempt(job.id, {
				scopes: ["portfolio"],
				ttlSec: 3600,
			});
			attemptId = started.attempt.id;
			attemptToken = started.token;
			store.setAttemptPid(attemptId, deadPid);
			store.outboxPut("push", "drill-sending", { n: 1 });
			store.outboxPut("push", "drill-done", { n: 2 });
			store.outboxPut("push", "drill-pending", { n: 3 });
			// claim in insertion order: sending, done
			const claimed = store.outboxClaim(2);
			expect(claimed).toHaveLength(2);
			const sending = claimed[0] as { id: number };
			const done = claimed[1] as { id: number };
			store.outboxDone(done.id);
			sendingId = sending.id;
			doneId = done.id;
			store.inboxPut("drill", "evt-1", { x: 1 });
			const [row] = store.inboxClaim(1);
			inboxId = (row as { id: number }).id;
		} finally {
			store.close();
		}
		// stale artefacts must still be on disk
		expect(existsSync(join(home, "run", "houseviewd.lock"))).toBe(true);
		expect(existsSync(join(home, "run", "houseviewd.sock"))).toBe(true);

		// 3. restart
		const second = await startDaemon();
		expect(second.recovered.staleAttempts).toEqual([attemptId]);
		expect(second.recovered.requeuedJobs).toEqual([jobId]);
		expect(second.recovered.failedJobs).toEqual([]);
		expect(second.recovered.resetOutbox).toBe(1);
		expect(second.recovered.resetInbox).toBe(1);

		// attempt-bound token is revoked, the unbound one survives
		const err = await call(attemptToken).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(RpcError);
		expect((err as RpcError).code).toBe(-32001);
		await expect(call(freeToken)).resolves.toBeTruthy();

		// 4. state check with the daemon dead (read-only getters, no claiming)
		await kill9();
		const check = openStore();
		try {
			expect(check.getJob(jobId)?.status).toBe("queued");
			expect(check.getAttempt(attemptId)?.status).toBe("stale");
			expect(check.getOutbox(sendingId)?.status).toBe("pending");
			expect(check.getOutbox(doneId)?.status).toBe("done");
			expect(check.getInbox(inboxId)?.status).toBe("pending");
		} finally {
			check.close();
		}

		// 5. the daemon was killed again in step 4; restart: recovery is idempotent
		const third = await startDaemon();
		expect(third.recovered).toEqual({
			staleAttempts: [],
			requeuedJobs: [],
			failedJobs: [],
			resetOutbox: 0,
			resetInbox: 0,
		});
	});

	test("after_schedule_inbox: the fire's job is made exactly once", async () => {
		// a daily brief that fired 3 minutes ago (UTC)
		const fire = DateTime.utc().minus({ minutes: 3 }).startOf("minute");
		const d = await newDrill(
			{ FAKE_OUTPUTS: JSON.stringify([brief("今天没有变化。")]) },
			{
				schedules: `version: 1\ntimezone: UTC\nitems:\n  - id: drill\n    kind: brief\n    cron: "${fire.minute} ${fire.hour} * * *"\n`,
			},
		);
		// first boot: the scheduler notes the task (it starts from now)
		await up(d);
		await until("task noted", () =>
			peek(d, (s) => s.kvGet("scheduler:tasks")?.includes('"drill"')),
		);
		await sigkill(d);
		// pretend the task was known and the last tick was before the fire
		peek(d, (s) => {
			const tasks = JSON.parse(s.kvGet("scheduler:tasks") ?? "{}");
			tasks.drill.since = utcAgo(10);
			s.kvSet("scheduler:tasks", JSON.stringify(tasks));
			s.kvSet("scheduler:last_tick", utcAgo(5));
		});
		// the fire is written to the inbox, then the daemon dies
		launch(d, "after_schedule_inbox");
		await crashed(d);
		const key = `drill@${fire.toISO({ suppressMilliseconds: true })}`;
		expect(briefJobs(d)).toEqual([]);
		// restart: the inbox row becomes one job, which runs and is pushed
		await up(d);
		const job = await until("brief done", () =>
			briefJobs(d).find((j) => j.status === "succeeded"),
		);
		expect(job.key).toBe(key);
		await d.tg.waitFor(1, WAIT_MS);
		await pushesDone(d);
		await sigkill(d);
		await up(d);
		await sleep(2500);
		expect(briefJobs(d)).toHaveLength(1);
		expect(d.tg.received).toHaveLength(1);
		expect(d.tg.received[0]?.text).toContain("持仓简报");
		noSecret(d);
	});

	test("after_spawn_before_pid: the unrecorded process's late write is refused", async () => {
		const late = join(tmpdir(), `hv-late-${process.pid}-${Date.now()}.json`);
		const d = await newDrill({
			FAKE_OUTPUTS: JSON.stringify([brief("今天没有变化。")]),
			FAKE_LATE_RPC: late,
			FAKE_LATE_ON: "start",
			FAKE_LATE_DELAY_MS: "3000",
		});
		try {
			await up(d, "after_spawn_before_pid");
			runBrief(d);
			await crashed(d);
			const [job] = briefJobs(d);
			const [attempt] = peek(d, (s) => s.listAttempts(job?.id as string));
			expect(attempt?.status).toBe("running");
			expect(attempt?.pid).toBeNull();
			const st = await up(d);
			expect(st.recovered.staleAttempts).toEqual([attempt?.id]);
			expect(st.recovered.killedAttempts ?? []).toEqual([]);
			expect(st.recovered.failedJobs).toEqual([job?.id]);
			// the orphan (no pid on record) writes with its dead token
			const reply = await until("late write", () =>
				existsSync(late) ? JSON.parse(readFileSync(late, "utf8")) : null,
			);
			expect(reply.error?.code).toBe(-32001);
			// the interrupted brief is reported once
			const [msg] = await d.tg.waitFor(1, WAIT_MS);
			expect(msg?.text).toContain("简报没有完成");
			expect(msg?.text).toContain("daemon 重启");
			await sigkill(d);
			await up(d);
			await sleep(2500);
			expect(d.tg.received).toHaveLength(1);
			expect(peek(d, (s) => s.getJob(job?.id as string)?.status)).toBe(
				"failed",
			);
			noSecret(d);
		} finally {
			rmSync(late, { force: true });
		}
	});

	test("mid_attempt: the old process group is killed, its late write refused", async () => {
		const late = join(tmpdir(), `hv-late-${process.pid}-${Date.now()}.json`);
		const d = await newDrill({
			FAKE_OUTPUTS: JSON.stringify([brief("今天没有变化。")]),
			FAKE_SLEEPS: JSON.stringify([600_000]), // until killed, however slow the restart
			FAKE_LATE_RPC: late,
			FAKE_LATE_ON: "term",
		});
		try {
			await up(d);
			runBrief(d);
			const attempt = await until("harness running", () =>
				peek(d, (s) => s.listRunningAttempts().find((a) => a.pid !== null)),
			);
			const pid = attempt.pid as number;
			expect(alive(pid)).toBe(true);
			await sigkill(d);
			expect(alive(pid)).toBe(true); // outlives the daemon
			const st = await up(d);
			expect(st.recovered.staleAttempts).toEqual([attempt.id]);
			expect(st.recovered.killedAttempts).toEqual([attempt.id]);
			expect(st.recovered.failedJobs).toEqual([attempt.jobId]);
			// SIGTERM made it try one last write: refused
			const reply = await until("late write", () =>
				existsSync(late) ? JSON.parse(readFileSync(late, "utf8")) : null,
			);
			expect(reply.error?.code).toBe(-32001);
			await until("process gone", () => !alive(pid));
			const [msg] = await d.tg.waitFor(1, WAIT_MS);
			expect(msg?.text).toContain("简报没有完成");
			expect(peek(d, (s) => s.getJob(attempt.jobId)?.status)).toBe("failed");
			noSecret(d);
		} finally {
			rmSync(late, { force: true });
		}
	});

	test("a crash during the provenance rewrite sends the first output, unverified, once", async () => {
		const d = await newDrill({
			// round 1: a number with no ref (fails the check); round 2, the
			// rewrite, hangs until the daemon is killed
			FAKE_OUTPUTS: JSON.stringify([
				brief("组合今天涨了 3.5%。"),
				brief("今天没有变化。"),
			]),
			FAKE_SLEEPS: JSON.stringify([0, 600_000]),
		});
		await up(d);
		runBrief(d);
		const rewrite = await until("rewrite running", () =>
			peek(d, (s) =>
				s.listRunningAttempts().find((a) => a.n === 2 && a.pid !== null),
			),
		);
		expect(d.tg.received).toEqual([]);
		await sigkill(d);
		const st = await up(d);
		expect(st.recovered.staleAttempts).toEqual([rewrite.id]);
		expect(st.recovered.failedJobs).toEqual([rewrite.jobId]);
		const [msg] = await d.tg.waitFor(1, WAIT_MS);
		expect(msg?.text).toContain("组合今天涨了 3.5%");
		expect(msg?.text).toContain(
			"⚠ 有 1 个数字未核实（重写没有完成，发的是第一次的结果）。",
		);
		const meta = JSON.parse(
			readFileSync(join(d.home, "runs", rewrite.jobId, "meta.json"), "utf8"),
		);
		expect(meta.provenance).toMatchObject({
			status: "unverified",
			attempt: 1,
			rewritten: false,
		});
		expect(meta.provenance.rewrite_error).toContain("daemon 重启");
		await pushesDone(d);
		// another restart (and another after that) sends nothing more
		await sigkill(d);
		await up(d);
		await sleep(2500);
		await sigkill(d);
		await up(d);
		await sleep(2500);
		expect(d.tg.received).toHaveLength(1);
		noSecret(d);
	});

	test("after_push_http: resent once marked as a possible duplicate; never after done", async () => {
		const d = await newDrill();
		peek(d, (s) =>
			s.outboxPut("push", "push:drill:1", {
				message: { kind: "system", title: "演练", body: "第一条推送" },
			}),
		);
		// Telegram accepts it, the daemon dies before recording anything
		launch(d, "after_push_http");
		await crashed(d);
		expect(d.tg.received).toHaveLength(1);
		expect(d.tg.received[0]?.text).not.toContain(RESENT);
		// restart: sent again, marked
		const st = await up(d);
		expect(st.recovered.resetOutbox).toBe(1);
		await d.tg.waitFor(2, WAIT_MS);
		expect(d.tg.received[1]?.text).toContain(RESENT);
		expect(d.tg.received[1]?.text).toContain("第一条推送");
		await until("push done", () =>
			peek(d, (s) => s.outboxList("push").every((r) => r.status === "done")),
		);
		// killed after done: nothing is sent again
		await sigkill(d);
		await up(d);
		await sleep(2500);
		expect(d.tg.received).toHaveLength(2);
		noSecret(d);
	});

	test("after_push_recorded: the recorded remote id means no resend", async () => {
		const d = await newDrill();
		peek(d, (s) =>
			s.outboxPut("push", "push:drill:2", {
				message: { kind: "system", title: "演练", body: "第二条推送" },
			}),
		);
		launch(d, "after_push_recorded");
		await crashed(d);
		expect(d.tg.received).toHaveLength(1);
		await up(d);
		await until("push done", () =>
			peek(d, (s) => s.outboxList("push").every((r) => r.status === "done")),
		);
		await sleep(1500);
		expect(d.tg.received).toHaveLength(1);
		noSecret(d);
	});
});
