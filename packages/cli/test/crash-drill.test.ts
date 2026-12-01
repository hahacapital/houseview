import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcError, rpc, StateStore } from "@houseview/core";
import { DateTime } from "luxon";
import { afterAll, beforeAll, expect, test } from "vitest";

const main = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"src",
	"main.ts",
);
let home: string;
let child: ChildProcess | null = null;
let stderrBuf = "";
const stderrTail = () => stderrBuf.slice(-1500);

interface Status {
	pid: number;
	recovered: {
		staleAttempts: string[];
		requeuedJobs: string[];
		failedJobs: string[];
		resetOutbox: number;
		resetInbox: number;
	};
}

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
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (c.exitCode !== null)
			throw new Error(`daemon exited during start: ${stderrTail()}`);
		try {
			return (await rpc(home, "daemon.status")) as Status;
		} catch {
			await new Promise((r) => setTimeout(r, 150));
		}
	}
	throw new Error(`daemon did not come up: ${stderrTail()}`);
}

async function sigkill(): Promise<void> {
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

test("SIGKILL then restart recovers state and is idempotent", {
	timeout: 120_000,
}, async () => {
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
	await sigkill();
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
	await sigkill();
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
