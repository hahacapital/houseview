import { spawn } from "node:child_process";
import { afterEach, expect, test } from "vitest";
import { processStartTime, stopOrphan } from "../src/runner/orphans.js";
import { recover } from "../src/state/recover.js";
import { schedulerEnv } from "./support/scheduler-env.js";

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const leftovers: number[] = [];
afterEach(() => {
	for (const pid of leftovers.splice(0)) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			/* gone */
		}
	}
});

/** A stand-in harness left behind by an earlier daemon: its own process group, plus a child. */
function orphan(): number {
	const c = spawn(
		process.execPath,
		[
			"-e",
			"require('node:child_process').spawn('sleep',['60'],{stdio:'ignore'});setInterval(()=>{},1000)",
		],
		{ detached: true, stdio: "ignore" },
	);
	c.unref();
	const pid = c.pid as number;
	leftovers.push(pid);
	return pid;
}

function runningAttempt(
	e: ReturnType<typeof schedulerEnv>,
	pid: number,
	started: string | null,
) {
	const j = e.state.enqueueJob({
		kind: "brief",
		key: `brief:${pid}`,
		payload: {},
		maxAttempts: 1,
	});
	const { attempt, token } = e.state.startAttempt(j.id, {
		scopes: ["news"],
		ttlSec: 600,
	});
	e.state.setAttemptPid(attempt.id, pid, started);
	return { j, attempt, token };
}

async function until(f: () => boolean, ms = 8000): Promise<void> {
	const end = Date.now() + ms;
	while (!f()) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 50));
	}
}

test("processStartTime is stable for a process and null for a dead pid", () => {
	const a = processStartTime(process.pid);
	expect(a).not.toBeNull();
	expect(processStartTime(process.pid)).toBe(a);
	expect(processStartTime(2 ** 22 + 12345)).toBeNull();
});

test("recover() kills a leftover harness group whose pid and start time match, and marks it stale", async () => {
	const e = schedulerEnv();
	const pid = orphan();
	await until(() => processStartTime(pid) !== null);
	const { j, attempt, token } = runningAttempt(e, pid, processStartTime(pid));
	const rep = recover(e.state, alive);
	expect(rep.killedAttempts).toEqual([attempt.id]);
	expect(rep.staleAttempts).toEqual([attempt.id]);
	expect(e.state.getAttempt(attempt.id)?.status).toBe("stale");
	expect(e.state.getJob(j.id)?.status).toBe("failed");
	expect(e.state.verifyToken(token)).toBeNull();
	await until(() => !alive(pid));
});

test("recover() leaves a process alone when the start time differs (pid reused), still marking stale", async () => {
	const e = schedulerEnv();
	const pid = orphan();
	await until(() => processStartTime(pid) !== null);
	const { attempt } = runningAttempt(e, pid, "not-its-start-time");
	const rep = recover(e.state, alive);
	expect(rep.killedAttempts).toBeUndefined();
	expect(e.state.getAttempt(attempt.id)?.status).toBe("stale");
	await new Promise((r) => setTimeout(r, 300));
	expect(alive(pid)).toBe(true);
});

test("stopOrphan never kills without a recorded start time or a live pid", () => {
	const kills: number[] = [];
	const ops = { startTime: () => "1", kill: (p: number) => kills.push(p) };
	expect(stopOrphan({ pid: 5, pidStarted: null }, () => true, ops)).toBe(false);
	expect(stopOrphan({ pid: null, pidStarted: "1" }, () => true, ops)).toBe(
		false,
	);
	expect(stopOrphan({ pid: 5, pidStarted: "1" }, () => false, ops)).toBe(false);
	expect(stopOrphan({ pid: 5, pidStarted: "2" }, () => true, ops)).toBe(false);
	expect(stopOrphan({ pid: 5, pidStarted: "1" }, () => true, ops)).toBe(true);
	expect(kills).toEqual([5]);
});
