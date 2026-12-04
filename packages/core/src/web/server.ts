import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { zConnectorId, zVaultKind, zVaultName } from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import type { ConfigService } from "../config/service.js";
import type { DaemonModule } from "../daemon/services.js";
import { type Clock, isoUtc } from "../time.js";
import { wipe } from "../vault/crypto.js";
import { changeVault } from "../vault/grants.js";
import type { VaultService } from "../vault/service.js";
import {
	VaultBadPassphrase,
	VaultEntryNotFound,
	VaultStore,
} from "../vault/store.js";
import { appendUsage } from "../vault/usage.js";
import {
	type InputLinkParams,
	LINK_TTL_MS,
	type Link,
	type LinkKind,
	type LinkParams,
	LinkTable,
	newToken,
	type ViewLinkParams,
} from "./links.js";
import { APP_CSS, APP_JS, inputPage, messagePage, viewPage } from "./pages.js";

export const IDLE_MS = 10 * 60_000;
const MAX_BODY = 64 * 1024;
const HIDE_AFTER_S = 30;
const HOST = "127.0.0.1";

const SECURITY_HEADERS: Record<string, string> = {
	// connect-src: the page script posts with fetch() (see APP_JS).
	"Content-Security-Policy":
		"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "DENY",
	"Cross-Origin-Opener-Policy": "same-origin",
	"Cross-Origin-Resource-Policy": "same-origin",
};

const zInputParams = z.object({
	name: zVaultName,
	kind: zVaultKind,
	for_connector: zConnectorId.optional(),
	url: z.string().max(2000).optional(),
});

const zInputBody = z.object({
	secret: z.string().min(1).max(20_000),
	url: z.string().max(2000).optional(),
	username: z.string().max(500).optional(),
	grant: z.boolean().optional(),
	/** Needed to replace an entry or grant it to a connector (decision 5, amended 2026-12-04). */
	passphrase: z.string().min(1).max(1024).optional(),
});
const zViewBody = z.object({ passphrase: z.string().min(1).max(1024) });
const zCopyBody = z.object({ copy_token: z.string().max(100) });

export interface WebServerOptions {
	vault: VaultService;
	home: string;
	/** Milliseconds now; drives link expiry and idle shutdown. */
	now?: () => number;
	/** Timestamps written to usage.jsonl. */
	clock?: Clock;
	linkTtlMs?: number;
	idleMs?: number;
	/** Records grants ticked on the input page in changes.jsonl (C5). */
	config?: ConfigService;
}

export interface CreatedLink {
	url: string;
	expires_at: string;
	/** For a remote host: forward the port first, then open the url locally. */
	ssh_hint: string;
}

class HttpFail extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/**
 * The 127.0.0.1 page server for vault input and viewing. Started on demand
 * on a random port; closes itself once no link has been live for idleMs.
 * Every request must carry `Host: 127.0.0.1:<port>` (DNS rebinding) and every
 * POST `Origin: http://127.0.0.1:<port>` plus a JSON body (CSRF).
 */
export class WebServer implements DaemonModule {
	private server: http.Server | null = null;
	private starting: Promise<number> | null = null;
	private boundPort: number | null = null;
	private readonly links: LinkTable;
	private readonly now: () => number;
	private lastActive: number;
	private idleTimer: NodeJS.Timeout | undefined;

	constructor(private readonly o: WebServerOptions) {
		this.now = o.now ?? Date.now;
		this.links = new LinkTable(this.now, o.linkTtlMs ?? LINK_TTL_MS);
		this.lastActive = this.now();
	}

	get port(): number | null {
		return this.boundPort;
	}

	private usageAt(): string {
		return isoUtc(
			this.o.clock
				? this.o.clock()
				: DateTime.fromMillis(this.now(), { zone: "utc" }),
		);
	}

	async createLink<K extends LinkKind>(
		kind: K,
		params: LinkParams<K>,
	): Promise<CreatedLink> {
		if (kind === "input") zInputParams.parse(params);
		else zVaultName.parse((params as ViewLinkParams).name);
		const port = await this.ensureStarted();
		const l = this.links.create(kind, params);
		this.lastActive = this.now();
		return {
			url: `http://${HOST}:${port}/${kind}/${l.token}`,
			expires_at: isoUtc(DateTime.fromMillis(l.expiresAt, { zone: "utc" })),
			ssh_hint: `ssh -L ${port}:${HOST}:${port} ${os.userInfo().username}@${os.hostname()}`,
		};
	}

	private ensureStarted(): Promise<number> {
		if (this.server && this.boundPort !== null)
			return Promise.resolve(this.boundPort);
		this.starting ??= new Promise<number>((resolve, reject) => {
			const srv = http.createServer((req, res) => {
				this.handle(req, res).catch(() => {
					if (!res.headersSent) this.send(res, 500, "text/plain", "内部错误");
					else res.destroy();
				});
			});
			srv.requestTimeout = 30_000;
			srv.headersTimeout = 10_000;
			srv.keepAliveTimeout = 1_000;
			srv.once("error", reject);
			srv.listen(0, HOST, () => {
				srv.off("error", reject);
				this.server = srv;
				this.boundPort = (srv.address() as AddressInfo).port;
				this.idleTimer = setInterval(() => void this.checkIdle(), 30_000);
				this.idleTimer.unref();
				resolve(this.boundPort);
			});
		}).finally(() => {
			this.starting = null;
		});
		return this.starting;
	}

	/** Stops the server once nothing is live and it has been idle for idleMs. */
	async checkIdle(): Promise<void> {
		this.links.sweep();
		if (!this.server || this.links.hasLive()) return;
		const since = Math.max(this.lastActive, this.links.lastExpiry());
		if (this.now() - since >= (this.o.idleMs ?? IDLE_MS)) await this.stop();
	}

	private async stop(): Promise<void> {
		if (this.idleTimer) clearInterval(this.idleTimer);
		this.idleTimer = undefined;
		const srv = this.server;
		this.server = null;
		this.boundPort = null;
		if (srv) {
			srv.closeAllConnections();
			await new Promise<void>((r) => srv.close(() => r()));
		}
	}

	async close(): Promise<void> {
		this.links.clear();
		await this.stop();
	}

	private send(
		res: http.ServerResponse,
		status: number,
		type: string,
		body: string,
	): void {
		res.writeHead(status, {
			...SECURITY_HEADERS,
			"Content-Type": `${type}; charset=utf-8`,
			"Content-Length": Buffer.byteLength(body),
		});
		res.end(body);
	}

	private json(res: http.ServerResponse, status: number, v: unknown): void {
		this.send(res, status, "application/json", JSON.stringify(v));
	}

	private readBody(req: http.IncomingMessage): Promise<unknown> {
		const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim();
		if (type !== "application/json")
			return Promise.reject(new HttpFail(415, "只接受 JSON"));
		return new Promise((resolve, reject) => {
			const parts: Buffer[] = [];
			let size = 0;
			req.on("data", (c: Buffer) => {
				size += c.length;
				if (size > MAX_BODY) {
					reject(new HttpFail(413, "内容太长"));
					req.destroy();
					return;
				}
				parts.push(c);
			});
			req.on("end", () => {
				const raw = Buffer.concat(parts);
				try {
					resolve(JSON.parse(raw.toString("utf8")));
				} catch {
					reject(new HttpFail(400, "内容不是 JSON"));
				} finally {
					raw.fill(0);
					for (const p of parts) p.fill(0);
				}
			});
			req.on("error", () => reject(new HttpFail(400, "读取失败")));
		});
	}

	private async handle(
		req: http.IncomingMessage,
		res: http.ServerResponse,
	): Promise<void> {
		const port = this.boundPort;
		const origin = `http://${HOST}:${port}`;
		// DNS rebinding: a hostile name resolving to 127.0.0.1 still sends its own Host.
		if (port === null || req.headers.host !== `${HOST}:${port}`)
			return this.send(res, 403, "text/plain", "forbidden");
		const method = req.method ?? "";
		if (method === "POST" && req.headers.origin !== origin)
			return this.send(res, 403, "text/plain", "forbidden");
		const path = (req.url ?? "").split("?")[0] ?? "";

		if (method === "GET" && path === "/app.js")
			return this.send(res, 200, "text/javascript", APP_JS);
		if (method === "GET" && path === "/app.css")
			return this.send(res, 200, "text/css", APP_CSS);

		const m = /^\/(input|view)\/([A-Za-z0-9_-]{43})(\/copy)?$/.exec(path);
		if (!m || (method !== "GET" && method !== "POST"))
			return this.send(res, 404, "text/plain", "not found");
		const kind = m[1] as LinkKind;
		const token = m[2] as string;
		const isCopy = m[3] !== undefined;
		this.lastActive = this.now();

		try {
			if (isCopy) {
				if (kind !== "view" || method !== "POST")
					return this.send(res, 404, "text/plain", "not found");
				return await this.copy(res, token, await this.readBody(req));
			}
			const l = this.links.lookup(kind, token);
			if (l === undefined) return this.page(res, method, 404, "链接不存在");
			if (l === "gone")
				return this.page(
					res,
					method,
					410,
					"链接已用过或已过期，请回到对话里重新要一个",
				);
			if (method === "GET") {
				const html =
					kind === "input"
						? inputPage(
								l.params as InputLinkParams,
								!this.o.vault.locked && this.o.vault.store().has(l.params.name),
							)
						: viewPage(l.params as ViewLinkParams);
				return this.send(res, 200, "text/html", html);
			}
			const body = await this.readBody(req);
			// Re-check after the await: another POST may have used the link meanwhile.
			if (!this.links.isLive(l))
				return this.page(
					res,
					method,
					410,
					"链接已用过或已过期，请回到对话里重新要一个",
				);
			if (kind === "input") return await this.saveInput(res, l, body);
			return await this.reveal(res, l, body);
		} catch (e) {
			if (e instanceof HttpFail)
				return this.json(res, e.status, { error: e.message });
			throw e;
		}
	}

	private page(
		res: http.ServerResponse,
		method: string,
		status: number,
		text: string,
	): void {
		if (method === "GET")
			this.send(res, status, "text/html", messagePage("Houseview Vault", text));
		else this.json(res, status, { error: text });
	}

	private async saveInput(
		res: http.ServerResponse,
		l: Link,
		raw: unknown,
	): Promise<void> {
		const b = zInputBody.safeParse(raw);
		if (!b.success) throw new HttpFail(400, "内容不完整");
		const p = l.params as InputLinkParams;
		// `old` set means this replaces a secret; newGrant means it also grants
		// the entry to a connector (decision 5). Either needs the passphrase.
		const plan = () => {
			if (this.o.vault.locked)
				throw new HttpFail(
					423,
					"Vault 锁着，请先在终端执行 houseview unlock，再刷新本页提交",
				);
			const store = this.o.vault.store();
			const old = store.has(p.name) ? store.meta(p.name) : undefined;
			const newGrant =
				b.data.grant === true &&
				p.for_connector !== undefined &&
				!(old?.connectors ?? []).includes(p.for_connector);
			return { store, old, newGrant, guarded: old !== undefined || newGrant };
		};
		let checked = false;
		if (plan().guarded) {
			await this.checkPassphrase(l, b.data.passphrase);
			checked = true;
			if (!this.links.isLive(l))
				throw new HttpFail(410, "链接已用过或已过期，请回到对话里重新要一个");
		}
		const { store, old, newGrant, guarded } = plan();
		if (guarded && !checked)
			throw new HttpFail(409, "这个条目刚被改过，请刷新本页再提交");
		const connectors = [...(old?.connectors ?? [])];
		if (newGrant && p.for_connector) connectors.push(p.for_connector);
		const url = b.data.url || p.url || old?.url;
		const username = b.data.username || old?.username;
		const secret = Buffer.from(b.data.secret, "utf8");
		const save = (s: VaultStore) =>
			s.put(
				p.name,
				{
					kind: p.kind,
					...(url ? { url } : {}),
					...(username ? { username } : {}),
					...(old?.note ? { note: old.note } : {}),
					...(old?.expires_at ? { expires_at: old.expires_at } : {}),
					connectors: connectors.sort(),
				},
				secret,
			);
		try {
			// A grant is a config change: it goes into changes.jsonl like a hand edit.
			if (newGrant && this.o.config)
				changeVault(
					this.o.config,
					this.o.vault,
					p.name,
					{
						source: "manual_edit",
						note: `在本机输入页上授权给 ${p.for_connector}`,
					},
					save,
				);
			else save(store);
		} finally {
			wipe(secret);
		}
		l.used = true;
		const at = this.usageAt();
		appendUsage(this.o.home, {
			at,
			name: p.name,
			caller: "page",
			action: "put",
		});
		if (newGrant)
			appendUsage(this.o.home, {
				at,
				name: p.name,
				caller: "page",
				action: "grant",
			});
		this.json(res, 200, { ok: true });
	}

	/** Checks the passphrase against the file; a wrong one counts toward killing the link. */
	private async checkPassphrase(
		l: Link,
		passphrase: string | undefined,
	): Promise<void> {
		if (!passphrase)
			throw new HttpFail(
				401,
				"替换已有条目或授权给连接器，需要输入 Vault 口令",
			);
		if (l.busy) throw new HttpFail(429, "正在验证上一次输入");
		const pass = Buffer.from(passphrase, "utf8");
		l.busy = true;
		let ok: boolean;
		try {
			ok = await this.o.vault.verifyPassphrase(pass);
		} finally {
			l.busy = false;
			wipe(pass);
		}
		if (!ok) {
			l.failures++;
			throw new HttpFail(
				401,
				this.links.isLive(l) ? "口令不对" : "口令不对，这个链接已作废",
			);
		}
	}

	/** Re-derives the key from the passphrase against the file; the daemon's lock state is untouched. */
	private async reveal(
		res: http.ServerResponse,
		l: Link,
		raw: unknown,
	): Promise<void> {
		const b = zViewBody.safeParse(raw);
		if (!b.success) throw new HttpFail(401, "请输入 Vault 口令");
		if (l.busy) throw new HttpFail(429, "正在验证上一次输入");
		const name = (l.params as ViewLinkParams).name;
		const pass = Buffer.from(b.data.passphrase, "utf8");
		l.busy = true;
		let store: VaultStore;
		try {
			store = await VaultStore.open(this.o.vault.path).unlock(pass);
		} catch (e) {
			if (e instanceof VaultBadPassphrase) {
				l.failures++;
				throw new HttpFail(
					401,
					this.links.isLive(l) ? "口令不对" : "口令不对，这个链接已作废",
				);
			}
			throw e;
		} finally {
			l.busy = false;
			wipe(pass);
		}
		let secret: Buffer;
		let meta: { url?: string; username?: string };
		try {
			secret = store.reveal(name);
			meta = store.meta(name);
		} catch (e) {
			if (e instanceof VaultEntryNotFound) throw new HttpFail(404, e.message);
			throw e;
		} finally {
			store.lock();
		}
		l.used = true;
		l.copyToken = newToken();
		appendUsage(this.o.home, {
			at: this.usageAt(),
			name,
			caller: "page",
			action: "view",
		});
		const text = secret.toString("utf8");
		wipe(secret);
		this.json(res, 200, {
			secret: text,
			...(meta.url ? { url: meta.url } : {}),
			...(meta.username ? { username: meta.username } : {}),
			copy_token: l.copyToken,
			hide_after_s: HIDE_AFTER_S,
		});
	}

	private copy(res: http.ServerResponse, token: string, raw: unknown): void {
		const l = this.links.lookupCopy(token);
		if (l === undefined) throw new HttpFail(404, "链接不存在");
		if (l === "gone") throw new HttpFail(410, "链接已失效");
		const b = zCopyBody.safeParse(raw);
		const want = Buffer.from(l.copyToken ?? "");
		const got = Buffer.from(b.success ? b.data.copy_token : "");
		if (
			want.length === 0 ||
			got.length !== want.length ||
			!timingSafeEqual(got, want)
		)
			throw new HttpFail(403, "forbidden");
		l.copyUsed = true;
		appendUsage(this.o.home, {
			at: this.usageAt(),
			name: (l.params as ViewLinkParams).name,
			caller: "page",
			action: "copy",
		});
		res.writeHead(204, SECURITY_HEADERS);
		res.end();
	}
}
