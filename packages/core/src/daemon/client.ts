import net from "node:net";
import { join } from "node:path";

export class DaemonNotRunning extends Error {
	constructor() {
		super("Houseview 没在运行，执行 `houseview daemon start`");
		this.name = "DaemonNotRunning";
	}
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
	const timeoutMs = o.timeoutMs ?? 10_000;
	return new Promise((resolve, reject) => {
		const sock = net.createConnection(join(home, "run", "houseviewd.sock"));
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
