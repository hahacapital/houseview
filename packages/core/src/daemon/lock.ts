import {
	closeSync,
	openSync,
	readFileSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";

export class AlreadyRunning extends Error {
	constructor(readonly pid: number) {
		super(`houseviewd 已在运行 (pid ${pid})`);
		this.name = "AlreadyRunning";
	}
}

export interface Lock {
	path: string;
	pid: number;
	release(): void;
}

export const defaultIsAlive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
};

function readPid(path: string): number | null {
	// A concurrent starter may have created the file but not yet written the pid.
	for (let i = 0; i < 5; i++) {
		let s: string;
		try {
			s = readFileSync(path, "utf8").trim();
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw e;
		}
		const n = Number(s);
		if (/^\d+$/.test(s) && Number.isSafeInteger(n) && n > 0) return n;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
	}
	return -1; // unparseable: treated as dead
}

export function acquireLock(
	home: string,
	isAlive: (pid: number) => boolean = defaultIsAlive,
): Lock {
	const path = join(home, "run", "houseviewd.lock");
	for (let attempt = 0; attempt < 2; attempt++) {
		let fd: number;
		try {
			fd = openSync(path, "wx", 0o600);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			const pid = readPid(path);
			if (pid === null) continue; // vanished between open and read: retry
			if (pid > 0 && isAlive(pid)) throw new AlreadyRunning(pid);
			// Stale lock: remove only if it still names the same dead pid.
			if (readPid(path) === pid) {
				try {
					unlinkSync(path);
				} catch {
					/* someone else removed it */
				}
			}
			continue;
		}
		try {
			writeSync(fd, String(process.pid));
		} finally {
			closeSync(fd);
		}
		const mine = process.pid;
		return {
			path,
			pid: mine,
			release() {
				try {
					if (readFileSync(path, "utf8").trim() === String(mine))
						unlinkSync(path);
				} catch {
					/* already gone */
				}
			},
		};
	}
	const pid = readPid(path);
	throw new AlreadyRunning(pid !== null && pid > 0 ? pid : 0);
}
