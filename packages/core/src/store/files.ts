import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	truncateSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { decimalString } from "@houseview/protocol";
import { Decimal } from "decimal.js";

/**
 * JSON.stringify; Decimal serialises as a plain-notation string. Decimal's own
 * toJSON emits exponent form ("1e-8") which zDecimal rejects, so the replacer
 * intercepts before toJSON runs (it sees the raw value via `this[key]`).
 */
export function stringify(x: unknown): string {
	return JSON.stringify(x, function (this: Record<string, unknown>, k, v) {
		const raw = this[k];
		return Decimal.isDecimal(raw) ? decimalString(raw as Decimal) : v;
	});
}

/** Write a same-directory temp file, fsync, then rename over the target. */
export function atomicWriteText(path: string, text: string): void {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	const tmp = join(
		dir,
		`.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`,
	);
	const fd = openSync(tmp, "w");
	try {
		writeSync(fd, text);
		fsyncSync(fd);
	} catch (e) {
		closeSync(fd);
		unlinkSync(tmp);
		throw e;
	}
	closeSync(fd);
	renameSync(tmp, path);
}

/**
 * Write-once: like atomicWriteText, but the temp file is hard-linked into place,
 * which fails if the target exists. Returns false (and leaves the existing file
 * untouched) when it does, so concurrent writers never replace a finished file.
 */
export function atomicCreateText(path: string, text: string): boolean {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	const tmp = join(
		dir,
		`.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`,
	);
	const fd = openSync(tmp, "wx");
	try {
		try {
			writeSync(fd, text);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		linkSync(tmp, path);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw e;
	} finally {
		unlinkSync(tmp);
	}
}

/**
 * A crash mid-append can leave an unterminated last line. Before appending,
 * terminate it if it is a complete record (readJsonl already returns it),
 * otherwise cut it back to the last newline so new records never glue onto it.
 */
function repairTail(path: string): void {
	if (!existsSync(path) || statSync(path).size === 0) return;
	const buf = readFileSync(path);
	if (buf[buf.length - 1] === 0x0a) return;
	const cut = buf.lastIndexOf(0x0a) + 1;
	try {
		JSON.parse(buf.subarray(cut).toString("utf8"));
		appendFileSync(path, "\n");
	} catch {
		truncateSync(path, cut);
	}
}

export function appendJsonl(path: string, records: unknown[]): number {
	if (records.length === 0) return 0;
	mkdirSync(dirname(path), { recursive: true });
	repairTail(path);
	appendFileSync(path, records.map((r) => `${stringify(r)}\n`).join(""));
	return records.length;
}

/**
 * Parses one JSON value per line. An unparseable unterminated last line is a
 * torn append: it is skipped with a warning. Any other malformed line throws.
 */
export function readJsonl(path: string): unknown[] {
	if (!existsSync(path)) return [];
	const text = readFileSync(path, "utf8");
	const lines = text.split("\n");
	const out: unknown[] = [];
	lines.forEach((l, i) => {
		if (l.trim() === "") return;
		try {
			out.push(JSON.parse(l) as unknown);
		} catch (e) {
			const torn = i === lines.length - 1; // no newline after it
			if (torn) {
				console.warn(`${path}: skipping torn last line ${i + 1}`);
				return;
			}
			const why = e instanceof Error ? e.message : String(e);
			throw new Error(`${path}:${i + 1}: malformed JSON line (${why})`);
		}
	});
	return out;
}
