import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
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

export function appendJsonl(path: string, records: unknown[]): number {
	if (records.length === 0) return 0;
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, records.map((r) => `${stringify(r)}\n`).join(""));
	return records.length;
}

export function readJsonl(path: string): unknown[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter((l) => l.trim() !== "")
		.map((l) => JSON.parse(l) as unknown);
}
