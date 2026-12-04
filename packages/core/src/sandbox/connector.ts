import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AvailabilitySeams,
	BOOTSTRAP_PATH,
	buildBwrapArgs,
	bwrapFeatures,
	hostCaBundle,
	hostRootLinks,
	type PythonRuntime,
	SandboxUnavailable,
	sandboxAvailability,
} from "./bwrap.js";
import { type ProxyLogEntry, type ProxyOptions, startProxy } from "./proxy.js";

export interface SandboxResult {
	/** One parsed JSON value per stdout line, redacted. */
	rows: unknown[];
	/** The tail of stderr, redacted. */
	stderr: string;
	exitCode: number | null;
	/** We killed it: timeout, an oversized line or too many rows (see `errors`). */
	killed: boolean;
	/** Problems with the output, in Chinese; never contains the offending text. */
	errors: string[];
}

export const MAX_LINE_BYTES = 64 * 1024;
export const MAX_ROWS = 100_000;
const STDERR_TAIL_BYTES = 64 * 1024;
const MAX_ERRORS = 20;
const MIN_SECRET_LENGTH = 8;

type Redact = (s: string) => string;

/**
 * Replace each secret value (8+ characters, as the Vault Redactor does) with
 * `[vault:<name>]`. `secrets` is the `secrets` object handed to the connector.
 */
export function secretRedactor(secrets: unknown): Redact {
	if (typeof secrets !== "object" || secrets === null) return (s) => s;
	const pairs = Object.entries(secrets as Record<string, unknown>)
		.filter(
			(e): e is [string, string] =>
				typeof e[1] === "string" && e[1].length >= MIN_SECRET_LENGTH,
		)
		.sort((a, b) => b[1].length - a[1].length);
	if (pairs.length === 0) return (s) => s;
	return (s) => {
		let out = s;
		for (const [name, value] of pairs)
			out = out.split(value).join(`[vault:${name}]`);
		return out;
	};
}

function redactValue(v: unknown, redact: Redact): unknown {
	if (typeof v === "string") return redact(v);
	if (Array.isArray(v)) return v.map((x) => redactValue(x, redact));
	if (typeof v === "object" && v !== null) {
		const out: Record<string, unknown> = {};
		for (const [k, x] of Object.entries(v))
			out[redact(k)] = redactValue(x, redact);
		return out;
	}
	return v;
}

export interface RunJsonLinesOptions {
	command: string[];
	stdin: string;
	timeoutMs: number;
	redact: Redact;
	/** The child's whole environment (default: empty). */
	env?: NodeJS.ProcessEnv;
	maxRows?: number;
}

/**
 * Run `command` in its own process group, feed `stdin`, and collect one JSON value
 * per stdout line. Kills the whole group (SIGKILL) at the timeout, on a line over
 * 64 KiB, or past `maxRows`.
 */
export function runJsonLines(o: RunJsonLinesOptions): Promise<SandboxResult> {
	const maxRows = o.maxRows ?? MAX_ROWS;
	const [cmd, ...args] = o.command;
	if (cmd === undefined) throw new Error("runJsonLines: empty command");
	const rows: unknown[] = [];
	const errors: string[] = [];
	let killed = false;
	let lineNo = 0;
	let pending: Buffer = Buffer.alloc(0);
	let stderrTail: Buffer = Buffer.alloc(0);

	const child = spawn(cmd, args, {
		detached: true,
		env: o.env ?? {},
		stdio: ["pipe", "pipe", "pipe"],
	});
	const note = (e: string) => {
		if (errors.length < MAX_ERRORS) errors.push(e);
	};
	const kill = (why: string) => {
		if (!killed) note(why);
		killed = true;
		try {
			if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
		} catch {
			// already gone
		}
	};
	const timer = setTimeout(
		() => kill(`超时（${Math.round(o.timeoutMs / 1000)} 秒）被终止`),
		o.timeoutMs,
	);

	const takeLine = (line: Buffer) => {
		if (killed) return;
		lineNo++;
		const text = line.toString("utf8").replace(/\r$/, "");
		if (text.trim() === "") return;
		if (rows.length >= maxRows) {
			kill(`输出超过 ${maxRows} 行，已终止`);
			return;
		}
		try {
			rows.push(redactValue(JSON.parse(text), o.redact));
		} catch {
			note(`第 ${lineNo} 行不是 JSON`);
		}
	};

	child.stdout.on("data", (d: Buffer) => {
		if (killed) return;
		pending = pending.length === 0 ? d : Buffer.concat([pending, d]);
		for (;;) {
			const nl = pending.indexOf(10);
			if (nl < 0) break;
			if (nl > MAX_LINE_BYTES) break;
			takeLine(pending.subarray(0, nl));
			pending = pending.subarray(nl + 1);
			if (killed) return;
		}
		const nl = pending.indexOf(10);
		if ((nl < 0 ? pending.length : nl) > MAX_LINE_BYTES) {
			pending = Buffer.alloc(0);
			kill(`第 ${lineNo + 1} 行超过 64 KiB，已终止`);
		}
	});
	child.stderr.on("data", (d: Buffer) => {
		stderrTail = Buffer.concat([stderrTail, d]);
		if (stderrTail.length > STDERR_TAIL_BYTES * 2)
			stderrTail = stderrTail.subarray(stderrTail.length - STDERR_TAIL_BYTES);
	});
	child.stdin.on("error", () => {
		// the child may exit without reading its input
	});
	child.stdin.end(o.stdin);

	return new Promise((resolve, reject) => {
		child.once("error", (e) => {
			clearTimeout(timer);
			reject(e);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (!killed && pending.length > 0) takeLine(pending);
			const tail = stderrTail.subarray(
				Math.max(0, stderrTail.length - STDERR_TAIL_BYTES),
			);
			// Drop a UTF-8 sequence cut by the tail boundary.
			const stderr = o.redact(tail.toString("utf8").replace(/^�+/, ""));
			resolve({ rows, stderr, exitCode: code, killed, errors });
		});
	});
}

export interface SandboxRunOptions {
	/** Directory holding main.py; mounted read-only at /code. */
	codeDir: string;
	python: PythonRuntime;
	/** Written to the connector's stdin as JSON: `{secrets, since, until, ...}`. */
	input: object;
	/** Declared domains (and their subdomains) the proxy lets through on 443. */
	allow: string[];
	timeoutSec?: number;
	memMb?: number;
	/** Proxy log lines (host, verdict, bytes). */
	log?: (e: ProxyLogEntry) => void;
	/** Applied after the built-in redaction of `input.secrets` (e.g. the Vault Redactor). */
	redact?: Redact;
}

export interface SandboxSeams extends AvailabilitySeams {
	/** Test seam: the proxy's resolver and upstream dialler. */
	proxy?: Pick<ProxyOptions, "lookup" | "dial">;
}

const TMP_MB = 64;

/**
 * Run an agent-written connector (`<codeDir>/main.py`, standard library only) under
 * bubblewrap: no network except the allowlisting proxy, read-only code, private /tmp,
 * memory/process/file-size limits, a wall-clock limit. Throws SandboxUnavailable where
 * that isolation is not available (macOS, no bwrap): such code never runs unsandboxed.
 */
export async function runSandboxed(
	o: SandboxRunOptions,
	seams: SandboxSeams = {},
): Promise<SandboxResult> {
	const avail = sandboxAvailability(seams);
	if (!avail.ok) throw new SandboxUnavailable(avail.reason);
	const codeDir = realpathSync(o.codeDir);
	if (!existsSync(join(codeDir, "main.py")))
		throw new Error(`连接器目录里没有 main.py：${codeDir}`);

	const secrets = (o.input as { secrets?: unknown }).secrets;
	const builtIn = secretRedactor(secrets);
	const redact: Redact = o.redact
		? (s) => (o.redact as Redact)(builtIn(s))
		: builtIn;

	const dir = mkdtempSync(join(tmpdir(), "hv-sbx-"));
	const socketPath = join(dir, "proxy.sock");
	let proxy: { close(): Promise<void> } | undefined;
	try {
		proxy = await startProxy({
			socketPath,
			allow: o.allow,
			log: o.log ?? (() => {}),
			...seams.proxy,
		});
		const argv = buildBwrapArgs({
			python: o.python,
			codeDir,
			bootstrapPath: BOOTSTRAP_PATH,
			proxySocket: socketPath,
			caBundle: hostCaBundle(o.python),
			rootLinks: hostRootLinks(),
			features: bwrapFeatures(avail.bwrap),
			memMb: o.memMb ?? 512,
			tmpMb: TMP_MB,
		});
		return await runJsonLines({
			command: [avail.bwrap, ...argv],
			stdin: JSON.stringify(o.input),
			timeoutMs: (o.timeoutSec ?? 120) * 1000,
			redact,
			env: {},
		});
	} finally {
		await proxy?.close();
		rmSync(dir, { recursive: true, force: true });
	}
}
