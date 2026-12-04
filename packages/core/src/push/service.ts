import { createHash } from "node:crypto";
import type { ConfigChange, ConfigSnapshot } from "@houseview/protocol";
import { DateTime } from "luxon";
import type { PendingConfirmation } from "../config/apply.js";
import type { ConfigService, TesterResult } from "../config/service.js";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import {
	EnvSecretProvider,
	MissingSecret,
	type SecretProvider,
} from "../secrets.js";
import type { OutboxHandler } from "../state/dispatch.js";
import type { StateStore } from "../state/store.js";
import { type Clock, isoUtc } from "../time.js";
import { ToolFailed } from "../tools/context.js";
import type { VaultService } from "../vault/service.js";
import { VaultLocked } from "../vault/store.js";
import {
	confirmData,
	handleTelegramRow,
	KV_OFFSET,
	TELEGRAM_SOURCE,
	tail4,
} from "./bind.js";
import type { PushChannel, PushMessage } from "./channel.js";
import { PUSH_KIND, pushHandler, type StoredPush } from "./handler.js";
import { TelegramChannel, type TgUpdate, telegramPoll } from "./telegram.js";

/** A channel plus Telegram's button acknowledgement (TelegramChannel has both). */
export interface PushChannelLike extends PushChannel {
	answerCallback?(callbackId: string, text?: string): Promise<void>;
}

export type EnqueueResult = "queued" | "duplicate" | "capped" | "quiet";

export interface EnqueueOptions {
	/** Links the outbox row to the job that produced it. */
	jobId?: string;
	/**
	 * Counts toward limits.daily_pushes. Default: true for event and rule
	 * pushes, false for brief, reconcile, system and confirm (〔我定〕8).
	 */
	countsTowardCap?: boolean;
	/** Internal: reply to this chat instead of the bound one (not capped, not delayed). */
	to?: string;
}

export interface PushServiceOptions {
	state: StateStore;
	clock: Clock;
	config: ConfigService;
	/** Bot token from the vault (falls back to TELEGRAM_BOT_TOKEN); redaction. */
	vault?: VaultService;
	/** Without a vault: where the bot token comes from (default: environment). */
	secrets?: SecretProvider;
	/** Tests and crash drills only: a local fake Telegram (see telegramApiBaseFromEnv). */
	apiBase?: string;
	fetch?: typeof fetch;
	/** Test seam: the channel for a chat (default TelegramChannel). */
	channel?: (chatId: string) => PushChannelLike;
	/** Test seam: one getUpdates long poll (default telegramPoll). */
	poll?: (
		offset: number,
		signal: AbortSignal,
	) => Promise<{ updates: TgUpdate[]; nextOffset: number }>;
	/** Test seam (default: the vault's redactor). */
	redact?: (s: string) => string;
	/** One line per event worth a look (default stderr). Already redacted. */
	log?: (line: string) => void;
	/** getUpdates error backoff (default 5 s doubling to 5 min). */
	backoffMs?: { min: number; max: number };
	/** How long to wait before looking for a bot token again (default 60 s). */
	noTokenWaitMs?: number;
	/**
	 * Least time between two polls that brought nothing (default 1 s), so a
	 * server that answers at once instead of long-polling cannot spin the loop.
	 */
	minPollMs?: number;
}

/** kv keys of the daily counters, by local date. */
export const kvCount = (date: string) => `push:count:${date}`;
export const kvCapped = (date: string) => `push:capped:${date}`;
/** kv: permanent failures not yet reported, {count, last, since}. */
export const KV_FAILED_NOTE = "push:failed_note";

const CHANNEL_ID = "telegram";

/**
 * TELEGRAM_API_BASE lets tests and the crash drill point the daemon at a
 * local fake Telegram. Only loopback http is accepted: the bot token is in
 * every URL, so it must never be redirected anywhere else.
 */
export function telegramApiBaseFromEnv(
	env: NodeJS.ProcessEnv,
): string | undefined {
	const raw = env.TELEGRAM_API_BASE;
	if (raw === undefined || raw === "") return undefined;
	let u: URL;
	try {
		u = new URL(raw);
	} catch {
		throw new Error("TELEGRAM_API_BASE 不是合法的网址");
	}
	if (
		u.protocol !== "http:" ||
		!["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)
	)
		throw new Error(
			"TELEGRAM_API_BASE 只能指向本机（http://127.0.0.1:<port>），只给测试用",
		);
	return raw.replace(/\/+$/, "");
}

/**
 * Push (plan 6 part D2): the one way anything reaches the user's phone.
 * Producers call `enqueue`; the outbox handler sends; a getUpdates loop
 * handles /start binding and the 确认 / 取消 buttons of the confirm gateway.
 */
export class PushService implements DaemonModule {
	readonly outboxHandlers: Record<string, OutboxHandler>;
	readonly config: ConfigService;
	private readonly secrets: SecretProvider;
	private readonly o: PushServiceOptions;
	private stopped = false;
	private readonly abort = new AbortController();
	private loopDone: Promise<void> | undefined;
	private wake: (() => void) | undefined;
	private unsubscribe: (() => void)[] = [];
	private boundAtLoad: string | null = null;
	private attached = false;
	private lastLogged = "";

	constructor(o: PushServiceOptions) {
		this.o = o;
		this.config = o.config;
		this.secrets = o.vault?.secrets ?? o.secrets ?? new EnvSecretProvider();
		this.outboxHandlers = { [PUSH_KIND]: pushHandler(this) };
	}

	/**
	 * Hooks into the config service: the push tester, the Telegram confirm
	 * gateway and the "绑定成功" notice. Called by start(); idempotent.
	 */
	attach(): void {
		if (this.attached) return;
		this.attached = true;
		this.boundAtLoad = this.boundChat();
		this.config.registerTester("push", (change, after) =>
			this.testChange(change, after),
		);
		this.config.setConfirmGateway({ request: (p) => this.requestConfirm(p) });
		this.unsubscribe.push(
			this.config.store.onReload((cfg, file) => {
				if (file === "push") this.onPushReload(cfg);
			}),
		);
	}

	/** The daemon's factory (DEFAULT_MODULES.push); off without the config module. */
	static fromServices(svc: DaemonServices): PushService | undefined {
		if (svc.config === undefined) return undefined;
		return new PushService({
			state: svc.state,
			clock: svc.runtime.clock,
			config: svc.config,
			vault: svc.vault,
			apiBase: telegramApiBaseFromEnv(process.env),
		});
	}

	get state(): StateStore {
		return this.o.state;
	}

	now(): DateTime {
		return this.o.clock();
	}

	redact(s: string): string {
		if (this.o.redact) return this.o.redact(s);
		return this.o.vault ? this.o.vault.redactor.redact(s) : s;
	}

	log(line: string): void {
		const l = this.redact(line);
		if (this.o.log) this.o.log(l);
		else process.stderr.write(`[houseview push] ${l}\n`);
	}

	/** The bound Telegram chat id, or null. */
	boundChat(): string | null {
		return this.config.config().push.channels.telegram?.chat_id ?? null;
	}

	channelFor(chatId: string): PushChannelLike {
		if (this.o.channel) return this.o.channel(chatId);
		return new TelegramChannel(this.secrets, chatId, {
			apiBase: this.o.apiBase,
			fetch: this.o.fetch,
		});
	}

	/** Zone of the daily cap and quiet hours: schedules.yaml's, else this machine's. */
	zone(): string {
		return this.config.config().schedules.timezone ?? this.config.localZone;
	}

	localDate(at: DateTime = this.now()): string {
		return at.setZone(this.zone()).toFormat("yyyy-MM-dd");
	}

	// ---- enqueue: the API every producer uses ----

	/**
	 * Queue a push. Redacts title, body and button text first, then dedupes on
	 * `push:<key>:<sha256("telegram" + title + body)[:16]>`, so the same key
	 * with the same text is sent once and a changed text is a new push.
	 * - "duplicate": already queued or sent;
	 * - "capped": counted pushes reached limits.daily_pushes today; nothing is
	 *   queued, the day's capped count goes up (cappedOn) for the next brief;
	 * - "quiet": queued, held until push.yaml's quiet hours end (confirm
	 *   pushes are never held);
	 * - "queued": goes out on the next dispatcher tick.
	 */
	enqueue(m: PushMessage, key: string, o: EnqueueOptions = {}): EnqueueResult {
		if (key === "") throw new Error("push key must not be empty");
		const message: PushMessage = {
			kind: m.kind,
			title: this.redact(m.title),
			body: this.redact(m.body),
		};
		if (m.buttons)
			message.buttons = m.buttons.map((b) => ({
				text: this.redact(b.text),
				data: b.data,
			}));
		const hash = createHash("sha256")
			.update(CHANNEL_ID + message.title + message.body)
			.digest("hex")
			.slice(0, 16);
		const idem = `push:${key}:${hash}`;
		const counts =
			o.to === undefined &&
			(o.countsTowardCap ?? (m.kind === "event" || m.kind === "rule"));
		const nextAt =
			o.to !== undefined || m.kind === "confirm"
				? undefined
				: this.quietUntil();
		const stored: StoredPush = { message };
		if (o.to !== undefined) stored.to = o.to;
		const cap = this.config.config().limits.daily_pushes;
		const day = this.localDate();
		return this.state.transaction(() => {
			if (this.state.outboxByIdem(idem) !== null) return "duplicate";
			if (counts && Number(this.state.kvGet(kvCount(day)) ?? 0) >= cap) {
				this.state.kvIncr(kvCapped(day));
				return "capped";
			}
			this.state.outboxPut(PUSH_KIND, idem, stored, {
				jobId: o.jobId,
				nextAt,
			});
			if (counts) this.state.kvIncr(kvCount(day));
			return nextAt === undefined ? "queued" : "quiet";
		});
	}

	/** Pushes dropped by the daily cap on a local date (for "昨天另有 N 条提醒未推送"). */
	cappedOn(date: string): number {
		return Number(this.state.kvGet(kvCapped(date)) ?? 0);
	}

	/** Pushes counted toward the cap on a local date. */
	countedOn(date: string): number {
		return Number(this.state.kvGet(kvCount(date)) ?? 0);
	}

	/** When push.yaml's quiet hours end, if now is inside them. */
	private quietUntil(): string | undefined {
		const q = this.config.config().push.quiet_hours;
		if (q === undefined || q.start === q.end) return undefined;
		const local = this.now().setZone(this.zone());
		const hm = local.toFormat("HH:mm");
		const at = (d: DateTime, s: string) => {
			const [h, m] = s.split(":").map(Number);
			return d.set({ hour: h, minute: m, second: 0, millisecond: 0 });
		};
		let end: DateTime | undefined;
		if (q.start < q.end) {
			if (hm >= q.start && hm < q.end) end = at(local, q.end);
		} else if (hm >= q.start) end = at(local.plus({ days: 1 }), q.end);
		else if (hm < q.end) end = at(local, q.end);
		return end === undefined ? undefined : isoUtc(end);
	}

	// ---- permanent failures ----

	/** Remember a permanent failure; reported after the next push that goes out. */
	noteFailure(detail: string): void {
		const prev = JSON.parse(this.state.kvGet(KV_FAILED_NOTE) ?? "null") as {
			count: number;
			since: string;
		} | null;
		this.state.kvSet(
			KV_FAILED_NOTE,
			JSON.stringify({
				count: (prev?.count ?? 0) + 1,
				last: detail,
				since: prev?.since ?? isoUtc(this.now()),
			}),
		);
	}

	/** Called after a push went out: queue the note about earlier failures, if any. */
	afterDelivered(): void {
		const raw = this.state.kvGet(KV_FAILED_NOTE);
		if (raw === null) return;
		const n = JSON.parse(raw) as { count: number; last: string; since: string };
		this.state.transaction(() => {
			this.enqueue(
				{
					kind: "system",
					title: "有推送没发出去",
					body: `从 ${n.since} 起有 ${n.count} 条推送发送失败，没有重试。最近一次的原因：${n.last}`,
				},
				`push-failed:${n.since}`,
			);
			this.state.kvDelete(KV_FAILED_NOTE);
		});
	}

	// ---- config: tester, confirm gateway, binding notice ----

	private async testChange(
		change: ConfigChange,
		after: ConfigSnapshot,
	): Promise<TesterResult> {
		if (
			change.target !== "push" ||
			change.op !== "set" ||
			change.values.channels?.telegram === undefined
		)
			return { ok: true, detail: "没有改推送渠道，不需要试连" };
		const tg = after.push.channels.telegram;
		if (tg === undefined)
			return { ok: true, detail: "改完后不再推送到 Telegram" };
		if (tg.chat_id === null)
			return { ok: false, detail: "还没绑定 chat：给 bot 发 /start" };
		const r = await this.channelFor(tg.chat_id).test();
		return { ok: r.ok, detail: this.redact(r.detail) };
	}

	/** ConfirmGateway.request: a confirm push with 确认 / 取消 buttons. */
	private requestConfirm(p: PendingConfirmation): { via: string } {
		if (this.boundChat() === null)
			throw new ToolFailed(
				"这个客户端（Codex）不能按工具弹窗确认，确认要先配好 Telegram（Vault 存 bot token，给 bot 发 /start 并确认绑定），或在 Claude Code 里确认",
			);
		const yes = confirmData(p.proposal_id, true);
		if (Buffer.byteLength(yes, "utf8") > 64)
			throw new ToolFailed("提议编号太长，按钮放不下，请在 Claude Code 里确认");
		const diff = (
			this.state.getProposal(p.proposal_id)?.preview as { diff?: string }
		)?.diff;
		const until = DateTime.fromISO(p.expires_at, { zone: "utc" })
			.setZone(this.zone())
			.toFormat("MM-dd HH:mm");
		const parts = [p.summary];
		if (diff)
			parts.push(diff.length > 1500 ? `${diff.slice(0, 1500)}\n…` : diff);
		parts.push(
			`来自 ${p.client ?? "对话"}，${until} 前有效。点“确认”才会生效。`,
		);
		this.enqueue(
			{
				kind: "confirm",
				title: `请确认：${p.action}`,
				body: parts.join("\n\n"),
				buttons: [
					{ text: "确认", data: yes },
					{ text: "取消", data: confirmData(p.proposal_id, false) },
				],
			},
			`confirm:${p.proposal_id}`,
		);
		return { via: "telegram" };
	}

	private onPushReload(cfg: ConfigSnapshot): void {
		const chat = cfg.push.channels.telegram?.chat_id ?? null;
		const was = this.boundAtLoad;
		this.boundAtLoad = chat;
		if (chat === null || chat === was) return;
		this.enqueue(
			{
				kind: "system",
				title: "Houseview",
				body: "绑定成功：Houseview 的简报、提醒和确认按钮以后都发到这里。",
			},
			`bound:${chat}`,
		);
		this.log(`Telegram 已绑定到 chat ${tail4(chat)}`);
	}

	// ---- push_test ----

	/** push_test: a test message to the bound chat, sent now (not through the outbox). */
	async test(): Promise<{ ok: boolean; detail: string }> {
		const chat = this.boundChat();
		if (chat === null)
			return {
				ok: false,
				detail:
					"Telegram 还没绑定：先把 bot token 存进 Vault（条目 telegram_bot，授权给 telegram），再给 bot 发 /start，回到对话里确认绑定",
			};
		const r = await this.channelFor(chat).test();
		return { ok: r.ok, detail: this.redact(r.detail) };
	}

	// ---- getUpdates loop ----

	/**
	 * One poll: every update goes into the inbox (deduped on update_id) before
	 * the offset moves on, then the pending Telegram rows are handled. A crash
	 * in between re-polls the same updates, which the inbox ignores.
	 * Returns "no_token" when there is no bot token to poll with.
	 */
	async pollOnce(): Promise<"ok" | "empty" | "no_token"> {
		const offset = Number(this.state.kvGet(KV_OFFSET) ?? 0);
		let got: { updates: TgUpdate[]; nextOffset: number };
		try {
			got = await (this.o.poll ?? this.defaultPoll)(offset, this.abort.signal);
		} catch (e) {
			if (e instanceof MissingSecret) {
				// Quiet unless push.yaml expects Telegram: most setups have no bot.
				if (this.config.config().push.channels.telegram !== undefined)
					this.logOnce(`Telegram 轮询暂停：${e.message}`);
				return "no_token";
			}
			throw e;
		}
		if (this.stopped) return "ok";
		this.state.transaction(() => {
			for (const u of got.updates)
				this.state.inboxPut(TELEGRAM_SOURCE, `update:${u.updateId}`, u);
			if (got.nextOffset !== offset)
				this.state.kvSet(KV_OFFSET, String(got.nextOffset));
		});
		await this.processInbox();
		return got.updates.length > 0 ? "ok" : "empty";
	}

	/** Handle every pending Telegram inbox row (also those recovery reset). */
	async processInbox(): Promise<number> {
		let n = 0;
		while (!this.stopped) {
			const rows = this.state.inboxClaim(20, [TELEGRAM_SOURCE]);
			if (rows.length === 0) break;
			for (const row of rows) {
				if (this.stopped) return n;
				try {
					await handleTelegramRow(this, row);
					this.state.inboxDone(row.id);
				} catch (e) {
					const msg = this.redact(e instanceof Error ? e.message : String(e));
					this.log(`Telegram 消息处理失败：${msg}`);
					this.state.inboxDone(row.id, msg.slice(0, 500));
				}
				n++;
			}
		}
		return n;
	}

	private readonly defaultPoll = (offset: number, signal: AbortSignal) => {
		const base = this.o.fetch ?? fetch;
		const withStop: typeof fetch = (input, init) =>
			base(input, {
				...init,
				signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
			});
		return telegramPoll(this.secrets, offset, {
			apiBase: this.o.apiBase,
			fetch: withStop,
		});
	};

	private logOnce(line: string): void {
		if (line === this.lastLogged) return;
		this.lastLogged = line;
		this.log(line);
	}

	/** Resolves after `ms`, on close, or when the vault changes. */
	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(t);
				this.wake = undefined;
				resolve();
			};
			const t = setTimeout(done, ms);
			t.unref();
			this.wake = done;
		});
	}

	private async loop(): Promise<void> {
		const { min, max } = this.o.backoffMs ?? { min: 5_000, max: 300_000 };
		let failures = 0;
		while (!this.stopped) {
			const began = Date.now();
			try {
				const r = await this.pollOnce();
				if (this.stopped) break;
				if (r === "no_token") await this.sleep(this.o.noTokenWaitMs ?? 60_000);
				else {
					failures = 0;
					this.lastLogged = "";
					const gap = (this.o.minPollMs ?? 1000) - (Date.now() - began);
					if (r === "empty" && gap > 0) await this.sleep(gap);
				}
			} catch (e) {
				if (this.stopped) break;
				if (e instanceof VaultLocked && this.o.vault) {
					this.logOnce("Telegram 轮询等 Vault 解锁");
					await Promise.race([this.o.vault.whenUnlocked(), this.sleep(max)]);
					continue;
				}
				failures++;
				const wait = Math.min(min * 2 ** (failures - 1), max);
				this.logOnce(
					`Telegram 轮询出错，${Math.round(wait / 1000)} 秒后重试：${e instanceof Error ? e.message : String(e)}`,
				);
				await this.sleep(wait);
			}
		}
	}

	start(): void {
		this.attach();
		if (this.o.vault)
			this.unsubscribe.push(this.o.vault.onChange(() => this.wake?.()));
		this.loopDone = this.processInbox()
			.catch(() => 0)
			.then(() => this.loop());
	}

	async close(): Promise<void> {
		this.stopped = true;
		this.abort.abort();
		this.wake?.();
		for (const u of this.unsubscribe.splice(0)) u();
		if (this.attached) this.config.setConfirmGateway(undefined);
		await this.loopDone;
	}
}
