import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One sendMessage the fake Telegram accepted. */
export interface Received {
	chat_id: string;
	text: string;
}

/**
 * A local HTTP stand-in for the Telegram Bot API (plan 6 J2), for a daemon
 * started with TELEGRAM_API_BASE=<url>. It records every sendMessage and
 * answers getUpdates with no updates after a short wait (a long poll that
 * never brings anything); other methods succeed.
 */
export class FakeTelegram {
	readonly received: Received[] = [];
	private server: Server | undefined;
	private nextId = 1;
	url = "";

	async start(): Promise<this> {
		const s = createServer((req, res) => {
			let body = "";
			req.setEncoding("utf8");
			req.on("data", (d: string) => {
				body += d;
			});
			req.on("end", () => {
				const method = (req.url ?? "").split("/").at(-1) ?? "";
				const params = body
					? (JSON.parse(body) as Record<string, unknown>)
					: {};
				const reply = (result: unknown) => {
					res.setHeader("content-type", "application/json");
					res.end(JSON.stringify({ ok: true, result }));
				};
				if (method === "sendMessage") {
					this.received.push({
						chat_id: String(params.chat_id),
						text: String(params.text ?? ""),
					});
					reply({ message_id: this.nextId++ });
				} else if (method === "getUpdates") {
					const t = setTimeout(() => reply([]), 500);
					res.on("close", () => clearTimeout(t));
				} else if (method === "getMe") {
					reply({ id: 1, is_bot: true, username: "drill_bot" });
				} else reply(true);
			});
		});
		await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
		this.server = s;
		this.url = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
		return this;
	}

	/** Resolves once `n` messages arrived; rejects after `ms`. */
	async waitFor(n: number, ms = 30_000): Promise<Received[]> {
		const deadline = Date.now() + ms;
		while (this.received.length < n) {
			if (Date.now() > deadline)
				throw new Error(
					`fake Telegram got ${this.received.length} of ${n} messages: ${JSON.stringify(this.received)}`,
				);
			await new Promise((r) => setTimeout(r, 100));
		}
		return this.received;
	}

	async close(): Promise<void> {
		const s = this.server;
		if (!s) return;
		s.closeAllConnections();
		await new Promise<void>((r) => s.close(() => r()));
	}
}
