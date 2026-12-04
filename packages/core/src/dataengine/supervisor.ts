import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

/** The engine is not usable right now (timeout, crash, protocol error, restarting, closed). */
export class DataEngineUnavailable extends Error {
	constructor(reason: string) {
		super(`DataEngine 不可用：${reason}`);
		this.name = "DataEngineUnavailable";
		this.reason = reason;
	}
	readonly reason: string;
}

/** A JSON-RPC error response from the engine. The message is ours and passed through. */
export class DataEngineError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
		this.name = "DataEngineError";
	}
}

export interface DataEngineOptions {
	dbPath: string;
	command?: string[];
	/** Default per-request timeout; `timeouts` overrides it per method. */
	timeoutMs?: number;
	timeouts?: Partial<Record<string, number>>;
	/** A call fails at its method's timeout plus this, counted from call() (queue included). */
	deadlineMarginMs?: number;
	/** Delay before the next start is allowed after the n-th (0-based) consecutive failure. */
	restartBackoffMs?: (n: number) => number;
	/** Test seam: how to find the dataengine directory for the default command. */
	locateDir?: () => string;
	/** Base environment for the child, before sanitizedEnv (default process.env). */
	env?: NodeJS.ProcessEnv;
	/** HOUSEVIEW_HOME, where the default command looks for the install marker. */
	home?: string;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_METHOD_TIMEOUTS: Record<string, number> = {
	backtest_sweep: 300_000,
};
/**
 * Queue allowance on top of a method's timeout before its caller gets an error. It stays
 * below the client's ENGINE_TOOL_MARGIN_MS so the daemon's error reaches the client first.
 */
export const DEADLINE_MARGIN_MS = 20_000;
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
const STDERR_LINES = 200;
const CLOSE_GRACE_MS = 2000;

const defaultBackoff = (n: number): number =>
	Math.min(1000 * 2 ** Math.min(n, 30), 30_000);

/** Walk up from this module to the repo root and return <root>/dataengine. */
export function findDataEngineDir(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		const candidate = join(dir, "dataengine");
		if (existsSync(join(candidate, "pyproject.toml"))) return candidate;
		const parent = dirname(dir);
		if (parent === dir) throw new Error("cannot locate dataengine/");
		dir = parent;
	}
}

/**
 * Variables the engine may see: locale, paths, temp dirs, uv's own settings, and CA
 * certificate locations (uv needs them behind a corporate proxy; they hold no credentials).
 */
const ENV_ALLOW =
	/^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TZ|TMPDIR|TEMP|TMP|XDG_\w+|SYSTEMROOT|COMSPEC|UV_\w+|SSL_CERT_FILE|SSL_CERT_DIR|REQUESTS_CA_BUNDLE|NODE_EXTRA_CA_CERTS)$/i;
/** A uv setting that carries a credential. */
const UV_CREDENTIAL = /(_TOKEN|_PASSWORD|_KEY|_SECRET)$/i;

/** The allowlisted part of `env` (no credentials, proxies or database URLs reach the engine). */
export function sanitizedEnv(
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(env)) {
		if (!ENV_ALLOW.test(k)) continue;
		if (/^UV_/i.test(k) && UV_CREDENTIAL.test(k)) continue;
		out[k] = v;
	}
	return out;
}

/**
 * Holds the stamp of the lock the engine's environment was last synced to. Written by
 * the install, or by the supervisor after an online launch answers.
 */
export function installMarkerPath(home: string): string {
	return join(home, "runtime", ".installed");
}

/** Hash of the engine's uv.lock and pyproject.toml; a `git pull` that changes them changes it. */
export function installStamp(dataengineDir: string): string {
	const h = createHash("sha256");
	for (const f of ["uv.lock", "pyproject.toml"]) {
		h.update(readFileSync(join(dataengineDir, f)));
		h.update("\0");
	}
	return h.digest("hex").slice(0, 16);
}

/** True when the marker matches the current lock; a missing, empty or stale one is false. */
export function isInstalled(home: string, dataengineDir: string): boolean {
	try {
		return (
			readFileSync(installMarkerPath(home), "utf8").trim() ===
			installStamp(dataengineDir)
		);
	} catch {
		return false;
	}
}

/** Records that the environment is synced to the current lock. */
export function writeInstallMarker(home: string, dataengineDir: string): void {
	const p = installMarkerPath(home);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, `${installStamp(dataengineDir)}\n`);
}

/**
 * `uv run` for the engine. Once the marker matches the lock it neither syncs nor
 * touches the network at run time; otherwise uv syncs the locked environment first.
 */
export function defaultCommand(
	dbPath: string,
	locate: () => string = findDataEngineDir,
	home?: string,
): string[] {
	const dir = locate();
	const installed = home !== undefined && isInstalled(home, dir);
	return [
		"uv",
		"run",
		"--project",
		dir,
		"--frozen",
		...(installed ? ["--no-sync", "--offline"] : []),
		"--quiet",
		"python",
		"-m",
		"houseview_dataengine",
		"--db",
		dbPath,
	];
}

interface Pending {
	resolve: (v: unknown) => void;
	reject: (e: Error) => void;
	line: string;
	timeout: number;
	/** Written to the engine (it is the head of the line). */
	sent: boolean;
	/** The caller already has its answer (a deadline passed); a late reply is dropped. */
	settled: boolean;
	/** Run time limit, from when the request is sent; kills the process. */
	timer?: NodeJS.Timeout;
	/** Overall limit, from call(); fails only this call. */
	deadline?: NodeJS.Timeout;
}

interface Running {
	child: ChildProcess;
	pending: Map<number, Pending>;
	exited: Promise<void>;
	decoder: StringDecoder;
	buf: string;
	dead: boolean;
	/** Launched with an online sync: the first answer proves it worked, so write the marker. */
	markInstalled?: { home: string; dir: string };
}

export class DataEngine {
	private readonly command: string[] | undefined;
	private readonly dbPath: string;
	private readonly locateDir: () => string;
	private readonly timeoutMs: number;
	private readonly timeouts: Partial<Record<string, number>>;
	private readonly deadlineMarginMs: number;
	private readonly backoff: (n: number) => number;
	private readonly env: NodeJS.ProcessEnv | undefined;
	private readonly home: string | undefined;
	private run: Running | null = null;
	private nextId = 1;
	private failures = 0;
	private notBefore = 0;
	private lastFailure = "";
	private closed = false;
	private stderr: string[] = [];

	constructor(opts: DataEngineOptions) {
		this.command = opts.command;
		this.dbPath = opts.dbPath;
		this.locateDir = opts.locateDir ?? findDataEngineDir;
		this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.timeouts = { ...DEFAULT_METHOD_TIMEOUTS, ...opts.timeouts };
		this.deadlineMarginMs = opts.deadlineMarginMs ?? DEADLINE_MARGIN_MS;
		this.backoff = opts.restartBackoffMs ?? defaultBackoff;
		this.env = opts.env;
		this.home = opts.home;
	}

	/** Last 200 lines of the engine's stderr (never logged elsewhere). */
	stderrTail(): string[] {
		return [...this.stderr];
	}

	/** pid of the running subprocess, if any. */
	get pid(): number | undefined {
		return this.run?.child.pid;
	}

	/** The timeout that applies to a method. */
	timeoutFor(method: string): number {
		return this.timeouts[method] ?? this.timeoutMs;
	}

	call(method: string, params: unknown): Promise<unknown> {
		if (this.closed) return Promise.reject(new DataEngineUnavailable("已关闭"));
		const id = this.nextId++;
		const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
		if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) {
			return Promise.reject(new DataEngineError(-32602, "请求太大"));
		}
		let run: Running;
		try {
			run = this.ensureStarted();
		} catch (e) {
			return Promise.reject(e);
		}
		const timeout = this.timeoutFor(method);
		return new Promise<unknown>((resolve, reject) => {
			const p: Pending = {
				resolve,
				reject,
				line,
				timeout,
				sent: false,
				settled: false,
			};
			p.deadline = setTimeout(
				() => this.expire(run, id, p),
				timeout + this.deadlineMarginMs,
			);
			run.pending.set(id, p);
			this.sendHead(run);
		});
	}

	/**
	 * The engine handles requests one at a time, so only the head of the line is written to
	 * it, and its run timer starts then, not while it waits behind a long-running one.
	 */
	private sendHead(run: Running): void {
		if (run.dead) return;
		const head = run.pending.values().next().value as Pending | undefined;
		if (!head || head.sent) return;
		head.sent = true;
		head.timer = setTimeout(() => this.fail(run, "超时"), head.timeout);
		run.child.stdin?.write(head.line, (err) => {
			if (err) this.fail(run, "进程退出");
		});
	}

	/**
	 * A call's overall deadline passed. Still queued: it is dropped and never sent. Already
	 * running: the caller is answered now, the engine keeps it under its run timer, and the
	 * late reply is discarded.
	 */
	private expire(run: Running, id: number, p: Pending): void {
		if (p.settled) return;
		p.settled = true;
		if (!p.sent) run.pending.delete(id);
		p.reject(new DataEngineUnavailable(p.sent ? "超时" : "排队超时"));
	}

	async close(): Promise<void> {
		this.closed = true;
		const run = this.run;
		if (!run) return;
		this.failPending(run, "已关闭");
		run.child.stdin?.end();
		const timer = setTimeout(() => this.kill(run), CLOSE_GRACE_MS);
		await run.exited;
		clearTimeout(timer);
		this.run = null;
	}

	private ensureStarted(): Running {
		if (this.run && !this.run.dead) return this.run;
		if (Date.now() < this.notBefore) {
			throw new DataEngineUnavailable(
				`正在重启，请稍后再试（上次：${this.lastFailure}）`,
			);
		}
		let command: string[];
		let markInstalled: Running["markInstalled"];
		try {
			// Recomputed per launch: the marker may have been written since the last one.
			command =
				this.command ?? defaultCommand(this.dbPath, this.locateDir, this.home);
			if (!this.command && this.home && !command.includes("--no-sync"))
				markInstalled = { home: this.home, dir: this.locateDir() };
		} catch {
			throw new DataEngineUnavailable("无法启动");
		}
		const [cmd, ...args] = command;
		if (!cmd) throw new DataEngineUnavailable("无法启动");
		const child = spawn(cmd, args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: sanitizedEnv(this.env),
			detached: true, // own process group, so `uv run` and its python die together
		});
		let onExit: () => void = () => {};
		const exited = new Promise<void>((r) => {
			onExit = r;
		});
		const run: Running = {
			child,
			pending: new Map(),
			exited,
			decoder: new StringDecoder("utf8"),
			buf: "",
			dead: false,
			...(markInstalled ? { markInstalled } : {}),
		};
		this.run = run;
		child.stdout?.on("data", (d: Buffer) => this.onStdout(run, d));
		child.stderr?.on("data", (d: Buffer) => this.onStderr(d));
		child.stdin?.on("error", () => {});
		child.on("error", () => {
			this.fail(run, "无法启动");
			onExit();
		});
		child.on("close", () => {
			this.fail(run, "进程退出");
			onExit();
		});
		return run;
	}

	private onStderr(d: Buffer): void {
		const lines = d.toString("utf8").split("\n");
		if (lines.at(-1) === "") lines.pop();
		this.stderr.push(...lines);
		if (this.stderr.length > STDERR_LINES) {
			this.stderr.splice(0, this.stderr.length - STDERR_LINES);
		}
	}

	private onStdout(run: Running, chunk: Buffer): void {
		if (run.dead) return;
		run.buf += run.decoder.write(chunk);
		for (;;) {
			const nl = run.buf.indexOf("\n");
			if (nl < 0) break;
			const line = run.buf.slice(0, nl);
			run.buf = run.buf.slice(nl + 1);
			if (!this.onLine(run, line)) return;
		}
		if (Buffer.byteLength(run.buf) > MAX_LINE_BYTES) this.fail(run, "协议错误");
	}

	/** Returns false when the process was killed for a protocol error. */
	private onLine(run: Running, line: string): boolean {
		if (line.trim() === "") return true;
		let msg: unknown;
		try {
			msg = JSON.parse(line);
		} catch {
			this.fail(run, "协议错误");
			return false;
		}
		const m = msg as {
			id?: unknown;
			result?: unknown;
			error?: { code?: unknown; message?: unknown };
		};
		const p =
			m && typeof m === "object" && typeof m.id === "number"
				? run.pending.get(m.id)
				: undefined;
		if ((!p || typeof m.id !== "number") && this.closed) return true;
		if (!p || typeof m.id !== "number") {
			this.fail(run, "协议错误");
			return false;
		}
		run.pending.delete(m.id);
		clearTimeout(p.timer);
		clearTimeout(p.deadline);
		this.failures = 0;
		if (run.markInstalled) {
			const { home, dir } = run.markInstalled;
			run.markInstalled = undefined;
			try {
				writeInstallMarker(home, dir);
			} catch {
				// Best effort: without it the next launch just syncs online again.
			}
		}
		this.sendHead(run);
		if (p.settled) return true;
		if (m.error) {
			const code = typeof m.error.code === "number" ? m.error.code : -32603;
			const text =
				typeof m.error.message === "string"
					? m.error.message
					: "internal error";
			p.reject(new DataEngineError(code, text));
		} else {
			p.resolve(m.result);
		}
		return true;
	}

	private failPending(run: Running, reason: string): void {
		const pending = [...run.pending.values()];
		run.pending.clear();
		for (const p of pending) {
			clearTimeout(p.timer);
			clearTimeout(p.deadline);
			if (!p.settled) p.reject(new DataEngineUnavailable(reason));
		}
	}

	/** The process is unusable: kill it, fail everything in flight, schedule the backoff. */
	private fail(run: Running, reason: string): void {
		if (run.dead) return;
		run.dead = true;
		if (this.run === run) this.run = this.closed ? run : null;
		if (!this.closed) {
			this.notBefore = Date.now() + this.backoff(this.failures);
			this.failures++;
			this.lastFailure = reason;
		}
		this.failPending(run, reason);
		this.kill(run);
	}

	private kill(run: Running): void {
		const pid = run.child.pid;
		if (pid === undefined) return;
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				run.child.kill("SIGKILL");
			} catch {
				// already gone
			}
		}
	}
}
