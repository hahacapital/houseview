import net from "node:net";
import { join } from "node:path";
import {
	CONNECTOR_TEST_TIMEOUT_SEC,
	WORKFLOW_WAIT_MAX_SEC,
} from "@houseview/protocol";
// The supervisor module only uses node builtins, so the shim can still load this file.
import {
	DEFAULT_METHOD_TIMEOUTS,
	DEFAULT_TIMEOUT_MS,
} from "../dataengine/supervisor.js";

/** Default wait for one daemon call. */
export const RPC_TIMEOUT_MS = 10_000;
/** Extra wait on top of the engine's own timeout, so the daemon's -32003 arrives first. */
export const ENGINE_TOOL_MARGIN_MS = 30_000;
/** The DataEngine method each engine-backed tool calls. */
const ENGINE_TOOL_METHODS: Record<string, string> = {
	backtest_run: "backtest_run",
	backtest_sweep: "backtest_sweep",
};

/**
 * How long a client waits for tools.call of `tool`: engine-backed tools get the
 * supervisor's default timeout for their method plus a margin, connector_test its
 * sandbox limit plus that margin, workflow_wait its longest wait plus that
 * margin, others the rpc default.
 */
export function toolCallTimeoutMs(tool: string): number {
	// The sandbox run plus copying and validating its output.
	if (tool === "connector_test")
		return CONNECTOR_TEST_TIMEOUT_SEC * 1000 + ENGINE_TOOL_MARGIN_MS;
	// The longest wait the tool accepts, plus the margin.
	if (tool === "workflow_wait")
		return WORKFLOW_WAIT_MAX_SEC * 1000 + ENGINE_TOOL_MARGIN_MS;
	if (!Object.hasOwn(ENGINE_TOOL_METHODS, tool)) return RPC_TIMEOUT_MS;
	const method = ENGINE_TOOL_METHODS[tool] as string;
	const engine = Object.hasOwn(DEFAULT_METHOD_TIMEOUTS, method)
		? (DEFAULT_METHOD_TIMEOUTS[method] as number)
		: DEFAULT_TIMEOUT_MS;
	return engine + ENGINE_TOOL_MARGIN_MS;
}

export class DaemonNotRunning extends Error {
	constructor() {
		super("Houseview 没在运行，执行 `houseview daemon start`");
		this.name = "DaemonNotRunning";
	}
}

/** Largest unix socket path the OS accepts, in bytes (sun_path minus its NUL). */
export const SOCKET_PATH_MAX = process.platform === "darwin" ? 103 : 107;

/** The daemon socket path for `home` would not fit in a unix socket address. */
export class SocketPathTooLong extends Error {
	constructor(
		readonly path: string,
		readonly limit: number,
	) {
		super(
			`socket path too long (${Buffer.byteLength(path)} > ${limit} bytes): ${path}; set HOUSEVIEW_HOME to a shorter directory`,
		);
		this.name = "SocketPathTooLong";
	}
}

export function socketPathFor(home: string): string {
	return join(home, "run", "houseviewd.sock");
}

/** Throws SocketPathTooLong if `p` exceeds the platform limit; the message names `shown`. */
export function checkSocketPath(p: string, shown: string = p): void {
	if (Buffer.byteLength(p) > SOCKET_PATH_MAX)
		throw new SocketPathTooLong(shown, SOCKET_PATH_MAX);
}

export class RpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
		this.name = "RpcError";
	}
}

/** One JSON-RPC call over the daemon socket; one connection per call. */
export function rpc(
	home: string,
	method: string,
	params?: object,
	o: { timeoutMs?: number } = {},
): Promise<unknown> {
	const timeoutMs = o.timeoutMs ?? RPC_TIMEOUT_MS;
	const path = socketPathFor(home);
	try {
		checkSocketPath(path);
	} catch (e) {
		return Promise.reject(e);
	}
	return new Promise((resolve, reject) => {
		const sock = net.createConnection(path);
		let buf = "";
		let done = false;
		const finish = (fn: () => void): void => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			sock.destroy();
			fn();
		};
		const timer = setTimeout(
			() => finish(() => reject(new Error(`rpc ${method} timed out`))),
			timeoutMs,
		);
		sock.setEncoding("utf8");
		sock.on("connect", () => {
			sock.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? {} })}\n`,
			);
		});
		sock.on("data", (chunk: string) => {
			buf += chunk;
			const nl = buf.indexOf("\n");
			if (nl < 0) return;
			let msg: {
				result?: unknown;
				error?: { code: number; message: string };
			};
			try {
				msg = JSON.parse(buf.slice(0, nl));
			} catch {
				finish(() => reject(new Error("invalid response from daemon")));
				return;
			}
			finish(() => {
				if (msg.error) reject(new RpcError(msg.error.code, msg.error.message));
				else resolve(msg.result);
			});
		});
		sock.on("error", (e: NodeJS.ErrnoException) => {
			finish(() =>
				reject(
					e.code === "ENOENT" || e.code === "ECONNREFUSED"
						? new DaemonNotRunning()
						: e,
				),
			);
		});
		sock.on("close", () => {
			finish(() => reject(new Error("daemon closed the connection")));
		});
	});
}
