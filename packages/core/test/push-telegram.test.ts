import { inspect } from "node:util";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { PushPermanent, PushRetryLater } from "../src/push/channel.js";
import { RESENT_MARKER, renderTelegram, TG_MAX } from "../src/push/format.js";
import { TelegramChannel, telegramPoll } from "../src/push/telegram.js";
import type { SecretProvider } from "../src/secrets.js";

const TOKEN = "123456:hv-test-secret-0123456789";
const CHAT = "987654321";
const API = "https://api.telegram.org";

const secretCalls: [string, string][] = [];
const secrets: SecretProvider = {
	get(name, caller) {
		secretCalls.push([name, caller]);
		return TOKEN;
	},
};

type Sent = { method: string; url: string; body: Record<string, unknown> };
let sent: Sent[] = [];

/** Records every Bot API call; replies with `reply(method, body)`. */
function telegram(
	reply: (
		method: string,
		body: Record<string, unknown>,
	) => Response | Promise<Response> = (_m, _b) =>
		HttpResponse.json({ ok: true, result: { message_id: sent.length } }),
) {
	server.use(
		http.post(/^https:\/\/api\.telegram\.org\/bot[^/]+\/\w+$/, async (ctx) => {
			const url = ctx.request.url;
			const method = url.slice(url.lastIndexOf("/") + 1);
			const body = (await ctx.request.json()) as Record<string, unknown>;
			sent.push({ method, url, body });
			return reply(method, body);
		}),
	);
}

/** Everything an error could leak through when logged or serialized. */
function leakSurface(e: unknown): string {
	const err = e as Error;
	return [
		String(err),
		err.message,
		err.stack ?? "",
		inspect(err, { depth: 10 }),
		JSON.stringify(err),
	].join("\n");
}

async function caught(p: Promise<unknown>): Promise<unknown> {
	try {
		await p;
	} catch (e) {
		return e;
	}
	throw new Error("expected a rejection");
}

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
	server.resetHandlers();
	sent = [];
	secretCalls.length = 0;
});
afterAll(() => server.close());

const ch = () => new TelegramChannel(secrets, CHAT);

describe("renderTelegram", () => {
	test("escapes <, > and & in title and body", () => {
		const [html] = renderTelegram({
			title: "A&B <x>",
			body: "<script>alert(1)</script> & co",
		});
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt; &amp; co");
		expect(html).toContain("<b>A&amp;B &lt;x&gt;</b>");
		expect(html).not.toContain("<script>");
	});

	test("emits only code-generated tags", () => {
		const chunks = renderTelegram({
			title: "t",
			body: '<a href="javascript:x">x</a> <u>u</u> <pre>p</pre>',
			marker: "resent",
		});
		const tags = chunks.join("").match(/<\/?([a-z]+)/g) ?? [];
		for (const t of tags) expect(t).toMatch(/^<\/?(b|i|code|a)$/);
	});

	test("resent marker goes first", () => {
		const [html] = renderTelegram({ title: "t", body: "b", marker: "resent" });
		expect(html?.startsWith(`<i>${RESENT_MARKER}</i>`)).toBe(true);
	});

	test("splits long bodies on paragraph boundaries within the limit", () => {
		const para = "x".repeat(899);
		const body = Array.from({ length: 10 }, () => para).join("\n\n");
		const chunks = renderTelegram({ title: "t", body });
		expect(chunks).toHaveLength(3);
		for (const c of chunks) {
			expect(c.length).toBeLessThanOrEqual(TG_MAX);
			// every paragraph stays whole
			for (const p of c.replace("<b>t</b>", "").split("\n\n").filter(Boolean))
				expect(p).toBe(para);
		}
	});

	test("hard-cuts a paragraph longer than the limit without splitting an entity", () => {
		const chunks = renderTelegram({ title: "", body: "&".repeat(5000) });
		for (const c of chunks) {
			expect(c.length).toBeLessThanOrEqual(TG_MAX);
			expect(c).toMatch(/^(&amp;)+$/);
		}
		expect(chunks.join("")).toBe("&amp;".repeat(5000));
	});
});

describe("TelegramChannel.send", () => {
	test("sends HTML to the chat using the vault bot token", async () => {
		telegram(() => HttpResponse.json({ ok: true, result: { message_id: 42 } }));
		const r = await ch().send({ kind: "event", title: "AAPL", body: "跌 5%" });
		expect(r).toEqual({ remoteId: "42" });
		expect(secretCalls).toEqual([["telegram_bot", "telegram"]]);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.url).toBe(`${API}/bot${TOKEN}/sendMessage`);
		expect(sent[0]?.body).toMatchObject({
			chat_id: CHAT,
			parse_mode: "HTML",
			text: "<b>AAPL</b>\n\n跌 5%",
		});
	});

	test("a 9000-character body goes out as 3 messages, in order", async () => {
		telegram();
		const body = Array.from({ length: 10 }, (_, k) =>
			String(k).repeat(899),
		).join("\n\n");
		const r = await ch().send({ kind: "brief", title: "简报", body });
		expect(sent.map((s) => s.method)).toEqual([
			"sendMessage",
			"sendMessage",
			"sendMessage",
		]);
		expect(r.remoteId).toBe("1,2,3");
		const texts = sent.map((s) => String(s.body.text));
		expect(texts[0]).toContain("0".repeat(899));
		expect(texts[2]).toContain("9".repeat(899));
		const order = texts
			.join("")
			.match(/(\d)\1{898}/g)
			?.map((m) => m[0]);
		expect(order).toEqual(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]);
	});

	test("resent marker is prefixed to the text", async () => {
		telegram();
		await ch().send({
			kind: "rule",
			title: "规则",
			body: "b",
			marker: "resent",
		});
		expect(
			String(sent[0]?.body.text).startsWith(`<i>${RESENT_MARKER}</i>`),
		).toBe(true);
	});

	test("buttons become an inline keyboard on the last message", async () => {
		telegram();
		const body = Array.from({ length: 10 }, () => "y".repeat(899)).join("\n\n");
		await ch().send({
			kind: "confirm",
			title: "确认",
			body,
			buttons: [
				{ text: "确认", data: "cfm:p1:yes" },
				{ text: "取消", data: "cfm:p1:no" },
			],
		});
		expect(sent).toHaveLength(3);
		expect(sent[0]?.body.reply_markup).toBeUndefined();
		expect(sent[2]?.body.reply_markup).toEqual({
			inline_keyboard: [
				[
					{ text: "确认", callback_data: "cfm:p1:yes" },
					{ text: "取消", callback_data: "cfm:p1:no" },
				],
			],
		});
	});

	test("callback data over 64 bytes is rejected before anything is sent", async () => {
		telegram();
		const e = await caught(
			ch().send({
				kind: "confirm",
				title: "t",
				body: "b",
				buttons: [{ text: "x", data: "确".repeat(22) }], // 66 bytes
			}),
		);
		expect(e).toBeInstanceOf(PushPermanent);
		expect(sent).toHaveLength(0);
	});

	test("429 throws PushRetryLater with retry_after", async () => {
		telegram(() =>
			HttpResponse.json(
				{
					ok: false,
					error_code: 429,
					description: "Too Many Requests: retry after 17",
					parameters: { retry_after: 17 },
				},
				{ status: 429 },
			),
		);
		const e = await caught(ch().send({ kind: "event", title: "t", body: "b" }));
		expect(e).toBeInstanceOf(PushRetryLater);
		expect((e as PushRetryLater).seconds).toBe(17);
		expect(leakSurface(e)).not.toContain(TOKEN);
	});

	test("400 throws PushPermanent", async () => {
		telegram(() =>
			HttpResponse.json(
				{
					ok: false,
					error_code: 400,
					description: "Bad Request: chat not found",
				},
				{ status: 400 },
			),
		);
		const e = await caught(ch().send({ kind: "event", title: "t", body: "b" }));
		expect(e).toBeInstanceOf(PushPermanent);
		expect((e as Error).message).toContain("chat not found");
		expect(leakSurface(e)).not.toContain(TOKEN);
	});

	test("the token is scrubbed even if Telegram echoes it back", async () => {
		telegram(() =>
			HttpResponse.json(
				{
					ok: false,
					error_code: 400,
					description: `Bad Request: weird /bot${TOKEN}/sendMessage`,
				},
				{ status: 400 },
			),
		);
		const e = await caught(ch().send({ kind: "event", title: "t", body: "b" }));
		expect(e).toBeInstanceOf(PushPermanent);
		expect(leakSurface(e)).not.toContain(TOKEN);
		expect(leakSurface(e)).not.toContain("hv-test-secret");
	});

	test("5xx throws PushRetryLater(60)", async () => {
		telegram(() => new HttpResponse("bad gateway", { status: 502 }));
		const e = await caught(ch().send({ kind: "event", title: "t", body: "b" }));
		expect(e).toBeInstanceOf(PushRetryLater);
		expect((e as PushRetryLater).seconds).toBe(60);
		expect(leakSurface(e)).not.toContain(TOKEN);
	});

	test("network error throws PushRetryLater(60) without the URL", async () => {
		server.use(http.post(/api\.telegram\.org/, () => HttpResponse.error()));
		const e = await caught(ch().send({ kind: "event", title: "t", body: "b" }));
		expect(e).toBeInstanceOf(PushRetryLater);
		expect((e as PushRetryLater).seconds).toBe(60);
		expect(leakSurface(e)).not.toContain(TOKEN);
		expect(leakSurface(e)).not.toContain("api.telegram.org/bot");
	});

	test("secret provider errors pass through untouched", async () => {
		class VaultLocked extends Error {}
		const locked: SecretProvider = {
			get() {
				throw new VaultLocked("vault locked");
			},
		};
		const e = await caught(
			new TelegramChannel(locked, CHAT).send({
				kind: "event",
				title: "t",
				body: "b",
			}),
		);
		expect(e).toBeInstanceOf(VaultLocked);
	});

	test("apiBase can be overridden (crash drills use a local fake)", async () => {
		server.use(
			http.post(/^http:\/\/127\.0\.0\.1:8765\/bot[^/]+\/sendMessage$/, () =>
				HttpResponse.json({ ok: true, result: { message_id: 7 } }),
			),
		);
		const r = await new TelegramChannel(secrets, CHAT, {
			apiBase: "http://127.0.0.1:8765",
		}).send({ kind: "system", title: "t", body: "b" });
		expect(r.remoteId).toBe("7");
	});
});

describe("TelegramChannel.test", () => {
	test("calls getMe and sends a test message", async () => {
		telegram((method) =>
			method === "getMe"
				? HttpResponse.json({
						ok: true,
						result: { id: 1, is_bot: true, username: "hv_bot" },
					})
				: HttpResponse.json({ ok: true, result: { message_id: 3 } }),
		);
		const r = await ch().test();
		expect(r.ok).toBe(true);
		expect(r.detail).toContain("@hv_bot");
		expect(sent.map((s) => s.method)).toEqual(["getMe", "sendMessage"]);
		expect(String(sent[1]?.body.text)).toContain("Houseview 测试消息");
	});

	test("reports failure without the token", async () => {
		telegram(() =>
			HttpResponse.json(
				{ ok: false, error_code: 401, description: "Unauthorized" },
				{ status: 401 },
			),
		);
		const r = await ch().test();
		expect(r.ok).toBe(false);
		expect(r.detail).toContain("Unauthorized");
		expect(r.detail).not.toContain(TOKEN);
	});
});

describe("TelegramChannel.answerCallback", () => {
	test("answers a callback query", async () => {
		telegram(() => HttpResponse.json({ ok: true, result: true }));
		await ch().answerCallback("cbq-1", "已确认");
		expect(sent).toEqual([
			expect.objectContaining({
				method: "answerCallbackQuery",
				body: { callback_query_id: "cbq-1", text: "已确认" },
			}),
		]);
	});
});

describe("telegramPoll", () => {
	test("long-polls getUpdates and parses /start and callback_query", async () => {
		telegram(() =>
			HttpResponse.json({
				ok: true,
				result: [
					{
						update_id: 100,
						message: {
							message_id: 1,
							chat: { id: 555, type: "private" },
							from: { id: 555, is_bot: false, first_name: "Y" },
							date: 1700000000,
							text: "/start",
						},
					},
					{
						update_id: 101,
						message: {
							message_id: 2,
							chat: { id: 555, type: "private" },
							date: 1700000001,
							photo: [],
						},
					},
					{
						update_id: 102,
						callback_query: {
							id: "cbq-9",
							from: { id: 555, is_bot: false, first_name: "Y" },
							message: {
								message_id: 3,
								chat: { id: 555, type: "private" },
								date: 1700000002,
							},
							data: "cfm:p1:yes",
						},
					},
				],
			}),
		);
		const r = await telegramPoll(secrets, 99);
		expect(sent[0]?.method).toBe("getUpdates");
		expect(sent[0]?.body).toMatchObject({
			offset: 99,
			timeout: 25,
			allowed_updates: ["message", "callback_query"],
		});
		expect(secretCalls).toEqual([["telegram_bot", "telegram"]]);
		expect(r.updates).toEqual([
			{ kind: "message", updateId: 100, chatId: "555", text: "/start" },
			{
				kind: "callback",
				updateId: 102,
				chatId: "555",
				callbackId: "cbq-9",
				data: "cfm:p1:yes",
			},
		]);
		expect(r.nextOffset).toBe(103);
	});

	test("no updates keeps the offset", async () => {
		telegram(() => HttpResponse.json({ ok: true, result: [] }));
		const r = await telegramPoll(secrets, 7);
		expect(r).toEqual({ updates: [], nextOffset: 7 });
	});

	test("errors carry no token", async () => {
		telegram(() =>
			HttpResponse.json(
				{ ok: false, error_code: 409, description: "Conflict" },
				{ status: 409 },
			),
		);
		const e = await caught(telegramPoll(secrets, 0));
		expect(e).toBeInstanceOf(PushPermanent);
		expect(leakSurface(e)).not.toContain(TOKEN);
	});
});
