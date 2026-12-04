import {
	chmodSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
} from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { RPC_ERR, type ToolSpec, zRpcRequest } from "@houseview/protocol";
import { DateTime } from "luxon";
import { DataEngine } from "../dataengine/supervisor.js";
import { ensureLayout } from "../paths.js";
import {
	reportSelfCheck,
	runSelfCheck,
	type SelfCheckOptions,
} from "../selfcheck.js";
import { OutboxDispatcher, type OutboxHandler } from "../state/dispatch.js";
import { type RecoverReport, recover } from "../state/recover.js";
import { StateStore } from "../state/store.js";
import { EventStore } from "../store/events.js";
import { Ledger } from "../store/ledger.js";
import { SqliteSeriesStore } from "../store/series.js";
import { type Clock, isoUtc } from "../time.js";
import type { ToolContext } from "../tools/context.js";
import { redactJson, redactText } from "../vault/redact.js";
import { checkSocketPath, socketPathFor } from "./client.js";
import {
	AlreadyRunning,
	acquireLock,
	defaultIsAlive,
	type Lock,
} from "./lock.js";
import { METHODS } from "./methods/index.js";
import { type Caller, RpcError } from "./methods/method.js";
import {
	type DaemonModule,
	type DaemonServices,
	DEFAULT_MODULES,
	MODULE_KEYS,
	type ModuleKey,
	type ModuleOptions,
} from "./services.js";

export type { OutboxHandler };

export interface Daemon {
	socketPath: string;
	pid: number;
	recovered: RecoverReport;
	/** Idempotent; resolves once sockets, dispatcher, databases and lock are released. */
	close(): Promise<void>;
	/** Resolves after close() completes (whoever triggered it, e.g. daemon.stop). */
	closed: Promise<void>;
}

export interface StartOptions {
	home: string;
	clock?: Clock;
	isAlive?: (pid: number) => boolean;
	handlers?: Record<string, OutboxHandler>;
	/**
	 * Test seam: the DataEngine subprocess command (defaults to `uv run ...
	 * houseview_dataengine --db <home>/series/series.sqlite`).
	 */
	dataengineCommand?: string[];
	/** Test seam: DataEngine timeouts (default 120 s, backtest_sweep 300 s). */
	dataengineTimeouts?: {
		timeoutMs?: number;
		timeouts?: Partial<Record<string, number>>;
	};
	/**
	 * Optional modules (config, vault, push, ...), as instances or factories.
	 * A key given here, even as undefined, replaces DEFAULT_MODULES' entry.
	 */
	services?: ModuleOptions;
	/**
	 * The startup security self-check (plan 6 J1), run once modules are up
	 * and before the scheduler starts; a failure keeps the scheduler off.
	 * false skips it (and starts the scheduler); options are test seams.
	 */
	selfcheck?: false | SelfCheckOptions;
	/**
	 * @internal Test seam: the tool table the daemon serves (ToolContext.toolSpecs).
	 */
	toolSpecs?: readonly ToolSpec[];
	/** How long close() waits for each module's close() (default 5 s). */
	moduleCloseTimeoutMs?: number;
	/**
	 * @internal Test-only hooks to simulate races deterministically.
	 * Not part of the supported API.
	 */
	hooks?: { afterLock?: () => void; afterListen?: () => void };
}

const MAX_LINE = 1024 * 1024;
const TICK_MS = 1000;
const MODULE_CLOSE_MS = 5000;
const METHOD_BY_NAME = new Map(METHODS.map((m) => [m.name, m]));

/** Settles when `p` does or after `ms`, whichever is first; never rejects. */
function bounded(p: Promise<unknown>, ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		const t = setTimeout(resolve, ms);
		const done = () => {
			clearTimeout(t);
			resolve();
		};
		p.then(done, done);
	});
}

type Reply =
	| { id: unknown; result: unknown }
	| { id: unknown; error: { code: number; message: string } };

function coreVersion(): string {
	const raw = readFileSync(
		new URL("../../package.json", import.meta.url),
		"utf8",
	);
	return (JSON.parse(raw) as { version: string }).version;
}

function removeIfExists(p: string): void {
	try {
		unlinkSync(p);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
	}
}

export async function startDaemon(o: StartOptions): Promise<Daemon> {
	const clock: Clock = o.clock ?? (() => DateTime.utc());
	const isAlive = o.isAlive ?? defaultIsAlive;
	const handlers = o.handlers ?? {};
	const home = o.home;
	const socketPath = socketPathFor(home);
	// Checked before touching the filesystem so a bad path leaves nothing behind.
	// The socket is bound to a private temp name first, then renamed into place.
	// The temp name is no longer than the final one, so the final path's limit
	// is the binding one and errors always name the final path.
	const tmpPath = join(home, "run", `.hvd.${process.pid}`);
	checkSocketPath(socketPath);
	checkSocketPath(tmpPath, socketPath);
	ensureLayout(home);
	for (const dir of ["run", "state", "logs"]) chmodSync(join(home, dir), 0o700);
	const lock: Lock = acquireLock(home);
	let boundIno: number | undefined; // inode of the socket this daemon bound
	let renamed = false; // tmpPath has been renamed onto socketPath
	const checkOwner = (): void => {
		let cur = "";
		try {
			cur = readFileSync(lock.path, "utf8").trim();
		} catch {
			/* lock vanished */
		}
		if (cur !== String(process.pid)) {
			throw new AlreadyRunning(Number(cur) || 0);
		}
	};

	let state: StateStore | undefined;
	let series: SqliteSeriesStore | undefined;
	let events: EventStore | undefined;
	let dataengine: DataEngine | undefined;
	let server: net.Server | undefined;
	let timer: NodeJS.Timeout | undefined;
	let dispatcher: OutboxDispatcher | undefined;
	let ticking: Promise<void> | undefined;
	/** Modules built so far, in start order. */
	const modules: DaemonModule[] = [];
	const sockets = new Set<net.Socket>();

	let closePromise: Promise<void> | undefined;
	let resolveClosed!: () => void;
	const closed = new Promise<void>((r) => {
		resolveClosed = r;
	});

	const close = (): Promise<void> => {
		closePromise ??= (async () => {
			try {
				if (timer) clearInterval(timer);
				timer = undefined;
				dispatcher?.stop(); // a hung handler must not hold up shutdown
				await ticking;
				for (const s of sockets) s.destroy();
				if (server?.listening)
					await new Promise<void>((r) => server?.close(() => r()));
				// Modules stop after new requests are refused, before the stores close.
				for (const m of [...modules].reverse())
					await bounded(
						Promise.resolve().then(() => m.close?.()),
						o.moduleCloseTimeoutMs ?? MODULE_CLOSE_MS,
					);
				// Only ever remove a socket this daemon bound (matched by inode).
				removeIfExists(tmpPath);
				if (renamed && boundIno !== undefined) {
					try {
						if (statSync(socketPath).ino === boundIno)
							removeIfExists(socketPath);
					} catch {
						/* already gone */
					}
				}
				try {
					await dataengine?.close();
				} catch {
					/* best effort */
				}
				for (const c of [state, series, events]) {
					try {
						c?.close();
					} catch {
						/* best effort */
					}
				}
			} finally {
				lock.release();
				resolveClosed();
			}
		})();
		return closePromise;
	};

	try {
		o.hooks?.afterLock?.();
		checkOwner();
		removeIfExists(tmpPath); // our own leftover temp name, if any
		const seriesPath = join(home, "series", "series.sqlite");
		state = new StateStore(join(home, "state", "state.sqlite"), clock);
		series = new SqliteSeriesStore(seriesPath);
		events = new EventStore(seriesPath);
		// No subprocess until the first backtest call.
		dataengine = new DataEngine({
			dbPath: seriesPath,
			home,
			command: o.dataengineCommand,
			...o.dataengineTimeouts,
		});
		const ctx: ToolContext = {
			ledger: new Ledger(home),
			series,
			events,
			clock,
			dataengine,
			home,
			...(o.toolSpecs ? { toolSpecs: o.toolSpecs } : {}),
		};
		const recovered = recover(state, isAlive);
		const svc: DaemonServices = {
			state,
			ctx,
			runtime: {
				home,
				socketPath,
				pid: process.pid,
				version: coreVersion(),
				startedAt: isoUtc(clock()),
				recovered,
				clock,
				close,
			},
		};
		ctx.services = svc;
		const moduleOpts: ModuleOptions = { ...DEFAULT_MODULES, ...o.services };
		for (const key of MODULE_KEYS) {
			// Typed loosely so each part can give its module its own type.
			const opt = moduleOpts[key] as
				| DaemonModule
				| ((svc: DaemonServices) => DaemonModule | undefined)
				| undefined;
			const mod = typeof opt === "function" ? opt(svc) : opt;
			if (mod === undefined) continue;
			(svc as unknown as Record<ModuleKey, DaemonModule>)[key] = mod;
			modules.push(mod);
		}
		const store = state;

		/** "all" without a token; any token present must verify. */
		const authenticate = (raw: Record<string, unknown> | null): Caller => {
			if (raw === null || !("token" in raw)) return { scopes: "all" };
			const info =
				typeof raw.token === "string" ? store.verifyToken(raw.token) : null;
			if (!info)
				throw new RpcError(RPC_ERR.unauthorized, "token 无效、过期或已作废");
			return { scopes: info.scopes, token: info };
		};

		const dispatch = async (
			method: string,
			rawParams: unknown,
		): Promise<{ result: unknown; after?: () => void }> => {
			const m = METHOD_BY_NAME.get(method);
			if (m === undefined)
				throw new RpcError(RPC_ERR.method, `未知方法 ${method.slice(0, 100)}`);
			const parsed = m.params.safeParse(rawParams ?? {});
			if (!parsed.success)
				throw new RpcError(
					RPC_ERR.params,
					parsed.error.issues
						.slice(0, 5)
						.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
						.join("; "),
				);
			const raw =
				rawParams !== null && typeof rawParams === "object"
					? (rawParams as Record<string, unknown>)
					: null;
			// Management methods belong to the main agent: any token is refused.
			if (m.mainOnly && raw !== null && "token" in raw)
				throw new RpcError(RPC_ERR.forbidden, `${method} 只允许主 agent 调用`);
			const caller: Caller = m.mainOnly ? { scopes: "all" } : authenticate(raw);
			const client = (parsed.data as { client?: unknown }).client;
			if (typeof client === "string") caller.client = client;
			const r = await m.handler(svc, parsed.data, caller);
			// No reply may carry vault plaintext (a tool echoing a connector URL, ...).
			return { ...r, result: redactJson(svc, r.result) };
		};

		const handleLine = async (
			line: string,
			reply: (r: Reply, after?: () => void) => void,
		) => {
			let json: unknown;
			try {
				json = JSON.parse(line);
			} catch {
				reply({
					id: null,
					error: { code: RPC_ERR.parse, message: "解析失败" },
				});
				return;
			}
			const req = zRpcRequest.safeParse(json);
			if (!req.success) {
				reply({
					id: null,
					error: { code: RPC_ERR.invalid, message: "请求无效" },
				});
				return;
			}
			const { id, method, params } = req.data;
			const isNotification = id === undefined;
			let after: (() => void) | undefined;
			let out: Reply;
			try {
				const r = await dispatch(method, params);
				after = r.after;
				out = { id: id ?? null, result: r.result };
			} catch (e) {
				if (e instanceof RpcError)
					out = {
						id: id ?? null,
						error: { code: e.code, message: redactText(svc, e.message) },
					};
				else
					out = {
						id: id ?? null,
						error: { code: RPC_ERR.toolFailed, message: "内部错误" },
					};
			}
			if (isNotification) after?.();
			else reply(out, after);
		};

		server = net.createServer({ allowHalfOpen: true }, (sock) => {
			sockets.add(sock);
			sock.on("close", () => sockets.delete(sock));
			sock.on("error", () => sock.destroy());
			const send = (r: Reply, after?: () => void) => {
				if (sock.destroyed || !sock.writable) {
					after?.();
					return;
				}
				let out: string;
				try {
					out = JSON.stringify(r);
				} catch {
					out = JSON.stringify({
						id: null,
						error: { code: RPC_ERR.toolFailed, message: "内部错误" },
					});
				}
				sock.write(`${out}\n`, () => after?.());
			};
			let inflight = 0;
			let ended = false;
			const maybeEnd = () => {
				if (ended && inflight === 0 && !sock.destroyed) sock.end();
			};
			sock.on("end", () => {
				ended = true;
				maybeEnd();
			});
			let parts: Buffer[] = [];
			let partLen = 0;
			let discarding = false;
			const run = (line: string) => {
				inflight++;
				handleLine(line, send)
					.catch(() => {
						/* handleLine reports its own errors */
					})
					.finally(() => {
						inflight--;
						maybeEnd();
					});
			};
			sock.on("data", (chunk: Buffer) => {
				let start = 0;
				while (start < chunk.length) {
					const nl = chunk.indexOf(0x0a, start);
					const end = nl === -1 ? chunk.length : nl;
					if (discarding) {
						if (nl === -1) return;
						discarding = false;
						start = nl + 1;
						continue;
					}
					const piece = chunk.subarray(start, end);
					if (partLen + piece.length > MAX_LINE) {
						parts = [];
						partLen = 0;
						send({
							id: null,
							error: { code: RPC_ERR.invalid, message: "请求行超过 1 MiB" },
						});
						if (nl === -1) {
							discarding = true;
							return;
						}
						start = nl + 1;
						continue;
					}
					if (nl === -1) {
						parts.push(Buffer.from(piece));
						partLen += piece.length;
						return;
					}
					const line = Buffer.concat([...parts, piece]).toString("utf8");
					parts = [];
					partLen = 0;
					start = nl + 1;
					if (line.trim() !== "") run(line);
				}
			});
		});
		server.on("error", () => {
			/* per-connection errors are handled on the socket */
		});

		await new Promise<void>((resolve, reject) => {
			server?.once("error", reject);
			server?.listen(tmpPath, () => {
				server?.off("error", reject);
				resolve();
			});
		});
		chmodSync(tmpPath, 0o600);
		boundIno = statSync(tmpPath).ino;
		o.hooks?.afterListen?.();
		checkOwner();
		// Atomically replaces any stale socket; a loser never reaches this line.
		renameSync(tmpPath, socketPath);
		renamed = true;

		// The scheduler (the producer of unattended work) starts only after
		// the self-check passed (plan 6 J1); every other module starts first.
		const scheduler = svc.scheduler as DaemonModule | undefined;
		for (const m of modules) if (m !== scheduler) await m.start?.();
		if (o.selfcheck !== false) {
			const r = await runSelfCheck(svc, o.selfcheck || {});
			svc.runtime.selfcheck = r;
			reportSelfCheck(svc, r);
		}
		if (
			scheduler !== undefined &&
			closePromise === undefined &&
			svc.runtime.selfcheck?.ok !== false
		)
			await scheduler.start?.();

		const allHandlers: Record<string, OutboxHandler> = { ...handlers };
		for (const m of modules) Object.assign(allHandlers, m.outboxHandlers);
		if (Object.keys(allHandlers).length > 0) {
			const d = new OutboxDispatcher(store, allHandlers);
			dispatcher = d;
			timer = setInterval(() => {
				if (ticking) return;
				ticking = d
					.tick()
					.then(() => undefined)
					.catch(() => undefined)
					.finally(() => {
						ticking = undefined;
					});
			}, TICK_MS);
			timer.unref();
		}

		return { socketPath, pid: process.pid, recovered, close, closed };
	} catch (e) {
		await close();
		throw e;
	}
}
