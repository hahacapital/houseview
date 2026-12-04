import { z } from "zod";
import type { SecretProvider } from "../secrets.js";
import {
	type PushChannel,
	type PushMessage,
	PushPermanent,
	PushRetryLater,
} from "./channel.js";
import { renderTelegram } from "./format.js";

export const TELEGRAM_API = "https://api.telegram.org";
/** Vault entry name and the caller it must be granted to. */
const SECRET = "telegram_bot";
const CALLER = "telegram";
const CALLBACK_DATA_MAX = 64;
const POLL_TIMEOUT_S = 25;

export type TelegramOpts = {
	/** Tests and crash drills only (a local fake Telegram). */
	apiBase?: string;
	fetch?: typeof fetch;
};

export type TgUpdate =
	| { kind: "message"; updateId: number; chatId: string; text: string }
	| {
			kind: "callback";
			updateId: number;
			chatId: string;
			callbackId: string;
			data: string;
	  };

const zResponse = z.object({
	ok: z.boolean(),
	result: z.unknown().optional(),
	error_code: z.number().optional(),
	description: z.string().optional(),
	parameters: z.object({ retry_after: z.number().optional() }).optional(),
});

const zChat = z.object({ id: z.union([z.number(), z.string()]) });
const zUpdate = z.object({
	update_id: z.number(),
	message: z.object({ chat: zChat, text: z.string().optional() }).optional(),
	callback_query: z
		.object({
			id: z.string(),
			from: z.object({ id: z.union([z.number(), z.string()]) }),
			message: z.object({ chat: zChat }).optional(),
			data: z.string().optional(),
		})
		.optional(),
});

/**
 * One Bot API call. The token is in the URL, so errors never include the URL
 * or the underlying fetch error (its message and cause can carry the URL), and
 * Telegram's own description is scrubbed of the token before use.
 */
async function callBot(
	token: string,
	method: string,
	params: Record<string, unknown>,
	o: TelegramOpts & { timeoutMs?: number },
): Promise<unknown> {
	const scrub = (s: string) =>
		token === ""
			? s
			: s
					.split(token)
					.join("[vault:telegram_bot]")
					.split(encodeURIComponent(token))
					.join("[vault:telegram_bot]");
	let res: Response;
	try {
		res = await (o.fetch ?? fetch)(
			`${o.apiBase ?? TELEGRAM_API}/bot${token}/${method}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(params),
				signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
			},
		);
	} catch (e) {
		const name = e instanceof Error ? e.name : "Error";
		throw new PushRetryLater(
			60,
			name === "TimeoutError"
				? `Telegram ${method} 超时`
				: `连不上 Telegram（${method}，${name}）`,
		);
	}
	let body: z.infer<typeof zResponse> | undefined;
	try {
		const parsed = zResponse.safeParse(await res.json());
		body = parsed.success ? parsed.data : undefined;
	} catch {
		body = undefined;
	}
	if (res.ok && body?.ok) return body.result;

	const code = body?.error_code ?? res.status;
	const desc = scrub(
		`Telegram ${method}: ${body?.description ?? `HTTP ${res.status}`}`,
	).slice(0, 300);
	if (code === 429)
		throw new PushRetryLater(body?.parameters?.retry_after ?? 60, desc);
	if (code >= 500 || body === undefined) throw new PushRetryLater(60, desc);
	throw new PushPermanent(desc);
}

export class TelegramChannel implements PushChannel {
	readonly id = "telegram";

	constructor(
		private readonly secrets: SecretProvider,
		private readonly chatId: string,
		private readonly o: TelegramOpts = {},
	) {}

	/**
	 * Sends the push, split into several messages if it is long. Buttons go on
	 * the last one. If a later part fails, a retry resends the earlier parts.
	 */
	async send(m: PushMessage): Promise<{ remoteId: string }> {
		const buttons = m.buttons ?? [];
		for (const b of buttons)
			if (Buffer.byteLength(b.data, "utf8") > CALLBACK_DATA_MAX)
				throw new PushPermanent(
					`按钮「${b.text}」的数据超过 ${CALLBACK_DATA_MAX} 字节`,
				);
		const chunks = renderTelegram(m);
		if (chunks.length === 0) throw new PushPermanent("推送内容为空");

		const token = this.secrets.get(SECRET, CALLER);
		const ids: string[] = [];
		for (const [k, text] of chunks.entries()) {
			const keyboard =
				k === chunks.length - 1 && buttons.length > 0
					? {
							reply_markup: {
								inline_keyboard: [
									buttons.map((b) => ({ text: b.text, callback_data: b.data })),
								],
							},
						}
					: {};
			const r = await callBot(
				token,
				"sendMessage",
				{ chat_id: this.chatId, text, parse_mode: "HTML", ...keyboard },
				this.o,
			);
			ids.push(String((r as { message_id?: unknown })?.message_id ?? ""));
		}
		return { remoteId: ids.join(",") };
	}

	async test(): Promise<{ ok: boolean; detail: string }> {
		try {
			const token = this.secrets.get(SECRET, CALLER);
			const me = (await callBot(token, "getMe", {}, this.o)) as {
				username?: string;
			};
			await this.send({
				kind: "system",
				title: "Houseview 测试消息",
				body: "推送渠道已接通。",
			});
			return {
				ok: true,
				detail: `已通过 @${me?.username ?? "?"} 发出测试消息`,
			};
		} catch (e) {
			return { ok: false, detail: e instanceof Error ? e.message : String(e) };
		}
	}

	/** Acknowledges a button press; `text` shows briefly in the chat. */
	async answerCallback(callbackId: string, text?: string): Promise<void> {
		const token = this.secrets.get(SECRET, CALLER);
		await callBot(
			token,
			"answerCallbackQuery",
			{ callback_query_id: callbackId, ...(text ? { text } : {}) },
			this.o,
		);
	}
}

/**
 * One `getUpdates` long poll (waits up to 25 s). Keeps text messages
 * (including `/start`) and button callbacks; anything else is dropped but still
 * advances `nextOffset`, which the caller stores after handling the updates.
 */
export async function telegramPoll(
	secrets: SecretProvider,
	offset: number,
	o: TelegramOpts & { timeoutS?: number } = {},
): Promise<{ updates: TgUpdate[]; nextOffset: number }> {
	const token = secrets.get(SECRET, CALLER);
	const timeoutS = o.timeoutS ?? POLL_TIMEOUT_S;
	const result = await callBot(
		token,
		"getUpdates",
		{
			offset,
			timeout: timeoutS,
			allowed_updates: ["message", "callback_query"],
		},
		{ ...o, timeoutMs: (timeoutS + 10) * 1000 },
	);
	const raw = Array.isArray(result) ? result : [];
	const updates: TgUpdate[] = [];
	let nextOffset = offset;
	for (const item of raw) {
		// advance past every update, even one we cannot parse, or it comes back forever
		const id = (item as { update_id?: unknown } | null)?.update_id;
		if (typeof id === "number") nextOffset = Math.max(nextOffset, id + 1);
		const p = zUpdate.safeParse(item);
		if (!p.success) continue;
		const u = p.data;
		const q = u.callback_query;
		if (u.message?.text !== undefined) {
			updates.push({
				kind: "message",
				updateId: u.update_id,
				chatId: String(u.message.chat.id),
				text: u.message.text,
			});
		} else if (q?.data !== undefined) {
			updates.push({
				kind: "callback",
				updateId: u.update_id,
				chatId: String(q.message?.chat.id ?? q.from.id),
				callbackId: q.id,
				data: q.data,
			});
		}
	}
	return { updates, nextOffset };
}
