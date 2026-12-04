import { crashPoint } from "../daemon/crash.js";
import { MissingSecret } from "../secrets.js";
import type { OutboxHandler } from "../state/dispatch.js";
import { OutboxGiveUp, OutboxRetryAt } from "../state/dispatch.js";
import type { OutboxRow } from "../state/queues.js";
import { isoUtc } from "../time.js";
import { VaultLocked } from "../vault/store.js";
import { type PushMessage, PushPermanent, PushRetryLater } from "./channel.js";
import type { PushService } from "./service.js";

/** The outbox kind every push uses. */
export const PUSH_KIND = "push";

/** What a push row stores (already redacted). */
export interface StoredPush {
	message: PushMessage;
	/** A reply to a chat that is not (yet) the bound one, e.g. the /start answer. */
	to?: string;
	/** Set right after the channel accepted it: a crash before outboxDone must not resend. */
	remote_id?: string;
}

/** How long a push waits for a locked vault before it looks again. */
export const LOCKED_RETRY_S = 60;

/**
 * The outbox handler for `push` rows (plan 6 D2):
 * - a row with remote_id went out before a crash: done, nothing sent;
 * - a row flagged uncertain (a crash or timeout cut a send short) is resent
 *   with the "↻ 重发（可能重复）" marker (〔我定〕7);
 * - PushRetryLater: retry at now + seconds; locked vault: wait without using a
 *   try; PushPermanent or no token: fail now, and a system push explains the
 *   permanent failures after the next push that does go out.
 */
export function pushHandler(svc: PushService): OutboxHandler {
	return async (row: OutboxRow, signal: AbortSignal) => {
		const stored = row.payload as StoredPush;
		if (stored.remote_id !== undefined) return;
		const chatId = stored.to ?? svc.boundChat();
		if (chatId === null)
			throw new OutboxGiveUp(
				"Telegram 还没绑定（给 bot 发 /start，再在对话里确认绑定），这条推送没有发出",
			);
		const message: PushMessage = { ...stored.message };
		if (row.uncertain) message.marker = "resent";
		else delete message.marker;

		// The dispatcher gave up waiting (row timeout or shutdown): the send
		// may still land, so the retry is marked as a possible duplicate.
		const onAbort = () => {
			try {
				svc.state.outboxMarkUncertain(row.id);
			} catch {
				/* the database is closing; recovery flags it at next start */
			}
		};
		signal.addEventListener("abort", onAbort, { once: true });
		let remoteId: string;
		try {
			remoteId = (await svc.channelFor(chatId).send(message)).remoteId;
		} catch (e) {
			throw outcome(svc, e);
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
		crashPoint("after_push_http");
		try {
			svc.state.outboxAnnotate(row.id, { ...stored, remote_id: remoteId });
			svc.afterDelivered();
		} catch {
			/* closed under us; the row stays sending and is resent marked */
		}
		crashPoint("after_push_recorded");
	};
}

function outcome(svc: PushService, e: unknown): Error {
	const now = svc.now();
	const text = (x: unknown) =>
		svc.redact(x instanceof Error ? x.message : String(x)).slice(0, 500);
	if (e instanceof VaultLocked)
		return new OutboxRetryAt(
			isoUtc(now.plus({ seconds: LOCKED_RETRY_S })),
			text(e),
			{ consumeTry: false },
		);
	if (e instanceof PushRetryLater)
		return new OutboxRetryAt(
			isoUtc(now.plus({ seconds: Math.max(1, e.seconds) })),
			text(e),
		);
	if (e instanceof PushPermanent) {
		svc.noteFailure(text(e));
		return new OutboxGiveUp(text(e));
	}
	if (e instanceof MissingSecret)
		return new OutboxGiveUp(
			`没有可用的 Telegram bot token（Vault 条目 telegram_bot 授权给 telegram，或环境变量 TELEGRAM_BOT_TOKEN）：${text(e)}`,
		);
	return new Error(text(e));
}
