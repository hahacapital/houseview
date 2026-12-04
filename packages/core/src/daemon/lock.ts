import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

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
	// The holder may have taken the lock but not yet written its pid.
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
	return null;
}

/**
 * The lock itself is an open exclusive SQLite transaction on run/houseviewd.lock.db, i.e. an
 * OS (fcntl) lock the kernel drops when the process dies, so neither a crash nor a pid reused
 * after a reboot can block the next start. run/houseviewd.lock only records the holder's pid.
 * The .db file is never deleted: a new inode would let two holders coexist.
 */
export function acquireLock(home: string): Lock {
	const path = join(home, "run", "houseviewd.lock");
	const db = new Database(join(home, "run", "houseviewd.lock.db"), {
		timeout: 0,
	});
	try {
		db.exec("BEGIN EXCLUSIVE");
	} catch (e) {
		db.close();
		if ((e as { code?: string }).code === "SQLITE_BUSY")
			throw new AlreadyRunning(readPid(path) ?? 0);
		throw e;
	}
	const mine = process.pid;
	try {
		const tmp = `${path}.${mine}`;
		writeFileSync(tmp, String(mine), { mode: 0o600 });
		renameSync(tmp, path);
	} catch (e) {
		db.close();
		throw e;
	}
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
			if (db.open) db.close();
		},
	};
}
