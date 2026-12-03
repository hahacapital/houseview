import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { join } from "node:path";

export type ChangeSource =
	| "proposal"
	| "undo"
	| "manual_edit"
	| "invalid_manual_edit"
	| "telegram_confirm";

/**
 * One line of <home>/config/changes.jsonl. `file` is a config file name
 * ("limits", ...) or another resource a change target owns ("vault", C5).
 * before/after have been through the redactor.
 */
export interface ChangeRecord {
	id: string;
	at: string;
	file: string;
	source: ChangeSource;
	proposal_id?: string;
	undo_of?: string;
	note?: string;
	before: unknown;
	after: unknown;
	before_sha256: string;
	after_sha256: string;
}

export function changesPath(home: string): string {
	return join(home, "config", "changes.jsonl");
}

/** True when the file is non-empty and its last byte is not a newline (a torn write). */
function endsTorn(p: string): boolean {
	if (!existsSync(p)) return false;
	const size = statSync(p).size;
	if (size === 0) return false;
	const fd = openSync(p, "r");
	try {
		const b = Buffer.alloc(1);
		readSync(fd, b, 0, 1, size - 1);
		return b[0] !== 0x0a;
	} finally {
		closeSync(fd);
	}
}

/**
 * Append one record as a single write, so a crash leaves at most a torn last
 * line; a torn line left by an earlier crash is closed off first.
 */
export function appendChange(home: string, r: ChangeRecord): void {
	mkdirSync(join(home, "config"), { recursive: true });
	const p = changesPath(home);
	const lead = endsTorn(p) ? "\n" : "";
	appendFileSync(p, `${lead}${JSON.stringify(r)}\n`);
}

/** Every record, oldest first; unparseable lines (a torn last write) are skipped. */
export function readChanges(home: string): ChangeRecord[] {
	const p = changesPath(home);
	if (!existsSync(p)) return [];
	const out: ChangeRecord[] = [];
	for (const line of readFileSync(p, "utf8").split("\n")) {
		if (line.trim() === "") continue;
		try {
			const r = JSON.parse(line) as ChangeRecord;
			if (typeof r?.id === "string" && typeof r.file === "string") out.push(r);
		} catch {
			/* torn line */
		}
	}
	return out;
}
