import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** How long a process group gets between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5000;

/**
 * When the process `pid` started, as an opaque string that differs between a
 * process and a later one that reuses its pid; null when it is gone or
 * unknown. Linux: field 22 of /proc/<pid>/stat (clock ticks since boot).
 * macOS: `ps -o lstart=`.
 */
export function processStartTime(pid: number): string | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (process.platform === "linux") {
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
			// comm (field 2) is in parentheses and may hold spaces or ")"
			const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
			// rest[0] is field 3 (state), so field 22 is rest[19]
			return rest[19] ?? null;
		} catch {
			return null;
		}
	}
	try {
		const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return out || null;
	} catch {
		return null;
	}
}

/** Sends `sig` to the process group led by `pid`; false when there is none. */
export function signalGroup(pid: number, sig: NodeJS.Signals): boolean {
	try {
		process.kill(-pid, sig);
		return true;
	} catch {
		return false;
	}
}

/** SIGTERM to the group now, SIGKILL after `graceMs` (the timer does not hold the process open). */
export function killGroup(pid: number, graceMs = KILL_GRACE_MS): void {
	if (!signalGroup(pid, "SIGTERM")) return;
	setTimeout(() => signalGroup(pid, "SIGKILL"), graceMs).unref();
}

/** What recover() uses to find and stop harness processes left by an earlier daemon. */
export interface OrphanOps {
	startTime(pid: number): string | null;
	kill(pid: number): void;
}

export const DEFAULT_ORPHAN_OPS: OrphanOps = {
	startTime: processStartTime,
	kill: (pid) => killGroup(pid),
};

/**
 * Plan 6 〔我定〕10: an attempt still `running` at daemon start belongs to an
 * earlier daemon, so its token is dead and its process only spends quota.
 * Its process group is killed only when the pid is alive and its start time
 * matches the one recorded; a different (or unrecorded) start time means the
 * pid was reused by an unrelated process, which is left alone. Returns
 * whether a kill was sent.
 */
export function stopOrphan(
	a: { pid: number | null; pidStarted: string | null },
	isAlive: (pid: number) => boolean,
	ops: OrphanOps = DEFAULT_ORPHAN_OPS,
): boolean {
	if (a.pid === null || a.pidStarted === null || !isAlive(a.pid)) return false;
	if (ops.startTime(a.pid) !== a.pidStarted) return false;
	ops.kill(a.pid);
	return true;
}
