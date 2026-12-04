import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import {
	type Captured,
	harnessEnv,
	spawnCapture,
	tailLines,
} from "../spawn.js";
import type { HarnessName, Transcript } from "./types.js";

export type Parsed = Omit<Transcript, "harness">;

export function emptyParsed(): Parsed {
	return {
		status: "error",
		answer: "",
		toolCalls: [],
		shellCalls: 0,
		costUsd: null,
		costEstimated: true,
		tokens: { input: 0, output: 0, cachedInput: 0 },
		model: null,
	};
}

/** One JSON object per line; blank and non-JSON lines are skipped. */
export function* jsonLines(text: string): Generator<Record<string, unknown>> {
	for (const line of text.split("\n")) {
		const s = line.trim();
		if (!s.startsWith("{")) continue;
		try {
			const v: unknown = JSON.parse(s);
			if (v && typeof v === "object" && !Array.isArray(v)) {
				yield v as Record<string, unknown>;
			}
		} catch {
			// not JSON: ignore
		}
	}
}

export function rec(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: {};
}

export function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Writes the raw stdout to `rawOut`, creating its directory. */
export function saveRaw(rawOut: string, stdout: string): void {
	mkdirSync(dirname(rawOut), { recursive: true });
	writeFileSync(rawOut, stdout);
}

/**
 * Rules shared by both harnesses. A detected env leak wins over everything
 * (the run is invalid however it ended); so does an error that `sticky`
 * marks as decided by the stream itself (houseview not connected): neither
 * is overwritten by abort, timeout or exit code, which are appended to
 * `error` instead ("; timed out", "; exited N"). Otherwise abort, then
 * timeout; a non-zero exit without a parsed result is an error carrying the
 * last 20 stderr lines.
 */
export function finish(
	harness: HarnessName,
	cap: Captured,
	parsed: Parsed,
	hasResult: boolean,
	sticky = false,
): Transcript {
	const t: Transcript = { harness, ...parsed };
	if (t.status === "env_leak" || (sticky && t.status === "error")) {
		const how = cap.aborted
			? "aborted"
			: cap.timedOut
				? "timed out"
				: cap.code !== 0
					? `exited ${cap.code}`
					: "";
		if (how) t.error = `${t.error ?? t.status}; ${how}`;
	} else if (cap.aborted) {
		t.status = "aborted";
		t.error = "aborted";
	} else if (cap.timedOut) {
		t.status = "timeout";
		t.error = "timed out";
	} else if (cap.code !== 0 && !hasResult) {
		t.status = "error";
		t.error = tailLines(cap.stderr) || `exited with code ${cap.code}`;
	}
	return t;
}

export function spawnFailure(harness: HarnessName, e: unknown): Transcript {
	return {
		harness,
		...emptyParsed(),
		status: "error",
		error: `failed to start ${harness}: ${(e as Error).message}`,
	};
}

/** Runs `<bin> <args>` the way a case would see it: allowlisted env, no stdin. */
export async function preflightRun(
	bin: string,
	args: string[],
	o: { cwd?: string; passEnv?: string[]; timeoutMs?: number } = {},
): Promise<Captured> {
	try {
		return await spawnCapture(bin, args, {
			cwd: o.cwd ?? tmpdir(),
			env: harnessEnv(process.env, tmpdir(), o.passEnv),
			timeoutMs: o.timeoutMs ?? 30_000,
		});
	} catch (e) {
		throw new Error(`cannot run "${bin}": ${(e as Error).message}`);
	}
}

/** `<bin> --version`; throws with a readable reason when it does not work. */
export async function binVersion(bin: string): Promise<string> {
	const cap = await preflightRun(bin, ["--version"]);
	const v = cap.stdout.trim();
	if (cap.code !== 0 || !v) {
		throw new Error(
			`"${bin} --version" failed (exit ${cap.code}${cap.timedOut ? ", timed out" : ""}): ${tailLines(cap.stderr, 5)}`,
		);
	}
	return v;
}

/**
 * Runs a CLI's own login check (no model call, PROBE.md) in the harness env
 * and throws unless `loggedIn` accepts its result. The output is never put in
 * the message: it can name the account.
 */
export async function checkLogin(
	bin: string,
	args: string[],
	loggedIn: (cap: Captured) => boolean,
	fix: string,
): Promise<void> {
	const cap = await preflightRun(bin, args);
	if (!loggedIn(cap)) {
		throw new Error(
			`${bin} 没有登录（${bin} ${args.join(" ")} 退出码 ${cap.code}${cap.timedOut ? "，超时" : ""}）；先运行 ${fix}`,
		);
	}
}
