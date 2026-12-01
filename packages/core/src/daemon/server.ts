import {
	chmodSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
} from "node:fs";
import net from "node:net";
import { join } from "node:path";
import {
	RPC_ERR,
	type Scope,
	toolJsonSchema,
	zRpcParams,
	zRpcRequest,
} from "@houseview/protocol";
import { DateTime } from "luxon";
import { DataEngine } from "../dataengine/supervisor.js";
import { ensureLayout } from "../paths.js";
import { OutboxDispatcher } from "../state/dispatch.js";
import type { OutboxRow } from "../state/queues.js";
import { type RecoverReport, recover } from "../state/recover.js";
import { InvalidParentToken, ScopeError, StateStore } from "../state/store.js";
import { EventStore } from "../store/events.js";
import { Ledger } from "../store/ledger.js";
import { SqliteSeriesStore } from "../store/series.js";
import { type Clock, isoUtc } from "../time.js";
import type { ToolContext } from "../tools/context.js";
import { resolveRef } from "../tools/refs.js";
import { callTool, listTools, ToolError } from "../tools/registry.js";
import {
	AlreadyRunning,
	acquireLock,
	defaultIsAlive,
	type Lock,
} from "./lock.js";

export type OutboxHandler = (row: OutboxRow) => Promise<void>;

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
	 * @internal Test-only hooks to simulate races deterministically.
	 * Not part of the supported API.
	 */
	hooks?: { afterLock?: () => void; afterListen?: () => void };
}

const MAX_LINE = 1024 * 1024;
/** Methods only the token-less main agent may call. */
const MAIN_ONLY = new Set([
	"daemon.status",
	"daemon.stop",
	"token.issue",
	"ref.resolve",
]);
const TICK_MS = 1000;

class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
	}
}

type Reply =
	| { id: unknown; result: unknown }
	| { id: unknown; error: { code: number; message: string } };

function socketPathFor(home: string): string {
	return join(home, "run", "houseviewd.sock");
}

/** Throws if `p` exceeds the platform limit; the message names `shown`. */
function checkSocketPath(p: string, shown: string = p): void {
	const limit = process.platform === "darwin" ? 103 : 107;
	if (Buffer.byteLength(p) > limit)
		throw new Error(
			`socket path too long (${Buffer.byteLength(shown)} > ${limit} bytes): ${shown}`,
		);
}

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
	const lock: Lock = acquireLock(home, isAlive);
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
	let ticking: Promise<void> | undefined;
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
				await ticking;
				for (const s of sockets) s.destroy();
				if (server?.listening)
					await new Promise<void>((r) => server?.close(() => r()));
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
		};
		const recovered = recover(state, isAlive);
		const store = state;
		const startedAt = isoUtc(clock());
		const version = coreVersion();

		const authScopes = (token: unknown): Scope[] | "all" => {
			if (token === undefined) return "all";
			const info = typeof token === "string" ? store.verifyToken(token) : null;
			if (!info)
				throw new RpcError(RPC_ERR.unauthorized, "token 无效、过期或已作废");
			return info.scopes;
		};

		const dispatch = async (
			method: string,
			rawParams: unknown,
		): Promise<{ result: unknown; after?: () => void }> => {
			if (!Object.hasOwn(zRpcParams, method))
				throw new RpcError(RPC_ERR.method, `未知方法 ${method.slice(0, 100)}`);
			const schema = zRpcParams[method as keyof typeof zRpcParams];
			const parsed = schema.safeParse(rawParams ?? {});
			if (!parsed.success)
				throw new RpcError(
					RPC_ERR.params,
					parsed.error.issues
						.slice(0, 5)
						.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
						.join("; "),
				);
			const p = parsed.data as Record<string, unknown>;
			// Management methods belong to the main agent: any token is refused.
			const raw = rawParams as Record<string, unknown> | null | undefined;
			if (
				MAIN_ONLY.has(method) &&
				raw &&
				typeof raw === "object" &&
				"token" in raw
			)
				throw new RpcError(RPC_ERR.forbidden, `${method} 只允许主 agent 调用`);
			switch (method) {
				case "daemon.status":
					return {
						result: { pid: process.pid, version, startedAt, home, recovered },
					};
				case "daemon.stop":
					return {
						result: { stopping: true, pid: process.pid },
						after: () => void close().catch(() => undefined),
					};
				case "tools.list": {
					const scopes = authScopes(p.token);
					return {
						result: {
							tools: listTools(scopes).map((t) => ({
								name: t.name,
								description: t.description,
								inputSchema: toolJsonSchema(t),
							})),
						},
					};
				}
				case "tools.call": {
					const scopes = authScopes(p.token);
					try {
						const result = await callTool(
							ctx,
							p.name as string,
							p.arguments,
							scopes,
						);
						return { result: { result } };
					} catch (e) {
						if (e instanceof ToolError)
							throw new RpcError(e.rpcCode, e.message);
						throw e;
					}
				}
				case "ref.resolve": {
					try {
						return { result: { value: resolveRef(ctx, p.ref as string) } };
					} catch (e) {
						if (e instanceof Error)
							throw new RpcError(RPC_ERR.params, e.message);
						throw e;
					}
				}
				case "token.issue": {
					try {
						const token = store.issueToken({
							scopes: p.scopes as Scope[],
							ttlSec: p.ttl_sec as number,
							parentToken: p.parent_token as string | undefined,
						});
						return { result: { token } };
					} catch (e) {
						if (e instanceof InvalidParentToken)
							throw new RpcError(
								RPC_ERR.unauthorized,
								"parent_token 无效、过期或已作废",
							);
						if (e instanceof ScopeError || e instanceof RangeError)
							throw new RpcError(RPC_ERR.params, e.message);
						throw e;
					}
				}
			}
			throw new RpcError(RPC_ERR.method, "未知方法");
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
					out = { id: id ?? null, error: { code: e.code, message: e.message } };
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

		if (Object.keys(handlers).length > 0) {
			const dispatcher = new OutboxDispatcher(store, handlers);
			timer = setInterval(() => {
				if (ticking) return;
				ticking = dispatcher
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
