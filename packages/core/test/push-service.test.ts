import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach, describe, expect, test } from "vitest";
import { ConfigService } from "../src/config/service.js";
import type { DaemonServices } from "../src/daemon/services.js";
import {
	type PushMessage,
	PushPermanent,
	PushRetryLater,
} from "../src/push/channel.js";
import {
	type PushChannelLike,
	PushService,
	telegramApiBaseFromEnv,
} from "../src/push/service.js";
import type { TgUpdate } from "../src/push/telegram.js";
import { OutboxDispatcher } from "../src/state/dispatch.js";
import { recover } from "../src/state/recover.js";
import { StateStore } from "../src/state/store.js";
import type { ToolContext } from "../src/tools/context.js";
import { callTool, ToolError } from "../src/tools/registry.js";
import { VaultLocked } from "../src/vault/store.js";
import { FAKE_SECRET, filesContaining } from "./support/secret-grep.js";

const NOW = DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" }); // 18:00 Shanghai
const CHAT = "111222333";
const OTHER = "444555666";
const BOUND = `channels:\n  telegram:\n    vault_entry: telegram_bot\n    chat_id: "${CHAT}"\n`;
const CODEX = "codex-mcp-client";

type Sent = { chatId: string; m: PushMessage };
const cleanup: (() => unknown)[] = [];
afterEach(() => {
	for (const f of cleanup.splice(0).reverse()) f();
});

function setup(
	o: {
		files?: Record<string, string>;
		send?: (chatId: string, m: PushMessage) => Promise<{ remoteId: string }>;
		test?: () => Promise<{ ok: boolean; detail: string }>;
		redact?: (s: string) => string;
	} = {},
) {
	const home = mkdtempSync(join(tmpdir(), "hv-push-"));
	mkdirSync(join(home, "config"));
	for (const [f, text] of Object.entries(o.files ?? {}))
		writeFileSync(join(home, "config", `${f}.yaml`), text);
	let now = NOW;
	const clock = () => now;
	const state = new StateStore(join(home, "state", "state.sqlite"), clock);
	const config = new ConfigService({
		home,
		clock,
		state,
		localZone: "Asia/Shanghai",
		clientsWithoutToolConfirm: [CODEX],
	});
	config.store.load();
	const sent: Sent[] = [];
	const answers: { callbackId: string; text?: string }[] = [];
	const tests: string[] = [];
	const logs: string[] = [];
	let n = 0;
	const channel = (chatId: string): PushChannelLike => ({
		id: "telegram",
		async send(m) {
			if (o.send) {
				const r = await o.send(chatId, m);
				sent.push({ chatId, m });
				return r;
			}
			sent.push({ chatId, m });
			n += 1;
			return { remoteId: String(n) };
		},
		async test() {
			tests.push(chatId);
			return o.test ? o.test() : { ok: true, detail: "已发出测试消息" };
		},
		async answerCallback(callbackId, text) {
			answers.push({ callbackId, text });
		},
	});
	let queued: TgUpdate[][] = [];
	const offsets: number[] = [];
	const push = new PushService({
		state,
		clock,
		config,
		channel,
		redact: o.redact,
		poll: async (offset) => {
			offsets.push(offset);
			const updates = queued.shift() ?? [];
			const last = updates.at(-1);
			return {
				updates,
				nextOffset: last ? last.updateId + 1 : offset,
			};
		},
		log: (l) => logs.push(l),
	});
	push.attach(); // start() without the getUpdates loop
	const dispatcher = new OutboxDispatcher(state, push.outboxHandlers, {
		rowTimeoutMs: 200,
	});
	const ctx = { clock, home } as unknown as ToolContext;
	ctx.services = { config, push, state } as unknown as DaemonServices;
	cleanup.push(async () => {
		dispatcher.stop();
		await push.close();
		config.close();
		state.close();
		rmSync(home, { recursive: true, force: true });
	});
	return {
		home,
		state,
		config,
		push,
		sent,
		answers,
		tests,
		logs,
		offsets,
		ctx,
		tick: () => dispatcher.tick(),
		/** Hand the next poll these updates, then poll once and handle them. */
		feed: async (...updates: TgUpdate[]) => {
			queued = [...queued, updates];
			await push.pollOnce();
		},
		advance: (s: number) => {
			now = now.plus({ seconds: s });
		},
		now: () => now,
	};
}

type Env = ReturnType<typeof setup>;
const msg = (
	body: string,
	kind: PushMessage["kind"] = "event",
): PushMessage => ({
	kind,
	title: "JPM 跌 6%",
	body,
});
const start = (updateId: number, chatId: string): TgUpdate => ({
	kind: "message",
	updateId,
	chatId,
	text: "/start",
});
const press = (updateId: number, chatId: string, data: string): TgUpdate => ({
	kind: "callback",
	updateId,
	chatId,
	callbackId: `cb${updateId}`,
	data,
});
const yaml = (t: Env, f: string) => {
	const p = join(t.home, "config", `${f}.yaml`);
	return existsSync(p) ? readFileSync(p, "utf8") : "";
};
const limits50 = {
	target: "limits",
	op: "set",
	values: { monthly_usd: 50 },
} as const;

/** A proposal from Codex waiting for the Telegram 确认 button. */
async function awaiting(t: Env): Promise<string> {
	const { proposal_id } = await t.config.propose(limits50, {
		scopes: "all",
		client: CODEX,
	});
	const r = await t.config.apply(proposal_id, { scopes: "all", client: CODEX });
	expect(r).toMatchObject({ status: "awaiting_confirmation", via: "telegram" });
	return proposal_id;
}

describe("enqueue", () => {
	test("the same key and content is sent once", async () => {
		const t = setup({ files: { push: BOUND } });
		expect(t.push.enqueue(msg("a"), "event:jpm")).toBe("queued");
		expect(t.push.enqueue(msg("a"), "event:jpm")).toBe("duplicate");
		expect(t.push.enqueue(msg("b"), "event:jpm")).toBe("queued");
		await t.tick();
		await t.tick();
		expect(t.sent.map((s) => s.m.body)).toEqual(["a", "b"]);
		expect(t.sent.every((s) => s.chatId === CHAT)).toBe(true);
	});

	test("idempotency key is push:<key>:<sha256(channel+title+body)[:16]> over the redacted text", () => {
		const t = setup({
			files: { push: BOUND },
			redact: (s) => s.split(FAKE_SECRET).join("[vault:x]"),
		});
		expect(t.push.enqueue(msg(`token ${FAKE_SECRET}`), "k1")).toBe("queued");
		const h = createHash("sha256")
			.update("telegram")
			.update("JPM 跌 6%")
			.update("token [vault:x]")
			.digest("hex")
			.slice(0, 16);
		const row = t.state.outboxByIdem(`push:k1:${h}`);
		expect(row).not.toBeNull();
		expect(JSON.stringify(row?.payload)).not.toContain(FAKE_SECRET);
		expect(filesContaining(t.home, FAKE_SECRET)).toEqual([]);
	});

	test("the 21st counted push of the day is capped; confirm and brief are not", () => {
		const t = setup({ files: { push: BOUND } });
		for (let i = 0; i < 20; i++)
			expect(t.push.enqueue(msg(`e${i}`), `event:${i}`)).toBe("queued");
		expect(t.push.enqueue(msg("e20"), "event:20")).toBe("capped");
		expect(t.state.kvGet("push:capped:2026-12-03")).toBe("1");
		expect(t.push.cappedOn("2026-12-03")).toBe(1);
		expect(t.push.enqueue(msg("r", "rule"), "rule:x")).toBe("capped");
		expect(t.push.cappedOn("2026-12-03")).toBe(2);
		expect(t.push.enqueue(msg("c", "confirm"), "confirm:x")).toBe("queued");
		expect(t.push.enqueue(msg("b", "brief"), "brief:x")).toBe("queued");
		expect(
			t.push.enqueue(msg("s", "system"), "system:x", {
				countsTowardCap: true,
			}),
		).toBe("capped");
		// the next local day starts a new count (Shanghai midnight = 16:00Z)
		t.advance(6 * 3600);
		expect(t.push.enqueue(msg("e21"), "event:21")).toBe("queued");
	});

	test("a push inside quiet hours waits until they end; confirm does not", () => {
		const t = setup({
			files: {
				push: `${BOUND}quiet_hours:\n  start: "17:00"\n  end: "08:00"\n`,
			},
		});
		expect(t.push.enqueue(msg("e"), "event:q")).toBe("quiet");
		expect(t.push.enqueue(msg("c", "confirm"), "confirm:q")).toBe("queued");
		const all = t.state.outboxList();
		expect(all.map((r) => [r.idemKey.split(":")[1], r.nextAt])).toEqual([
			["event", "2026-12-04T00:00:00Z"],
			["confirm", "2026-12-03T10:00:00Z"],
		]);
	});
});

describe("outbox handler", () => {
	test("PushRetryLater(30) moves next_at 30 s on", async () => {
		const t = setup({
			files: { push: BOUND },
			send: async () => {
				throw new PushRetryLater(30, "429");
			},
		});
		t.push.enqueue(msg("a"), "k");
		await t.tick();
		const [row] = t.state.outboxList();
		expect(row).toMatchObject({
			status: "pending",
			tries: 1,
			nextAt: "2026-12-03T10:00:30Z",
		});
	});

	test("a locked vault keeps the row pending without using a try", async () => {
		const t = setup({
			files: { push: BOUND },
			send: async () => {
				throw new VaultLocked();
			},
		});
		t.push.enqueue(msg("a"), "k");
		await t.tick();
		const [row] = t.state.outboxList();
		expect(row?.status).toBe("pending");
		expect(row?.tries).toBe(0);
		expect(row?.nextAt && row.nextAt > "2026-12-03T10:00:00Z").toBe(true);
	});

	test("a crash while sending resends once with the marker; done rows are never resent", async () => {
		const t = setup({ files: { push: BOUND } });
		t.push.enqueue(msg("done"), "k1");
		await t.tick();
		expect(t.sent).toHaveLength(1);
		t.push.enqueue(msg("cut"), "k2");
		expect(t.state.outboxClaim(10)).toHaveLength(1); // the daemon died here
		const rep = recover(t.state, () => false);
		expect(rep.resetOutbox).toBe(1);
		await t.tick();
		await t.tick();
		expect(t.sent.map((s) => [s.m.body, s.m.marker])).toEqual([
			["done", undefined],
			["cut", "resent"],
		]);
		recover(t.state, () => false);
		await t.tick();
		expect(t.sent).toHaveLength(2);
	});

	test("a row whose send finished before the crash is not resent", async () => {
		const t = setup({ files: { push: BOUND } });
		t.push.enqueue(msg("a"), "k");
		const [row] = t.state.outboxClaim(1);
		if (!row) throw new Error("no row");
		await t.push.outboxHandlers.push?.(row, new AbortController().signal);
		expect(t.sent).toHaveLength(1);
		// crashed before outboxDone
		recover(t.state, () => false);
		await t.tick();
		expect(t.sent).toHaveLength(1);
		expect(t.state.outboxList()[0]?.status).toBe("done");
	});

	test("a send that times out is resent with the marker", async () => {
		let first = true;
		const t = setup({
			files: { push: BOUND },
			send: (_c, _m) => {
				if (first) {
					first = false;
					return new Promise(() => {});
				}
				return Promise.resolve({ remoteId: "9" });
			},
		});
		t.push.enqueue(msg("a"), "k");
		await t.tick();
		const [row] = t.state.outboxList();
		expect(row).toMatchObject({ status: "pending", uncertain: true });
		t.advance(3600);
		await t.tick();
		expect(t.sent.map((s) => s.m.marker)).toEqual(["resent"]);
	});

	test("PushPermanent fails the row and a system note follows the next good send", async () => {
		let fail = true;
		const t = setup({
			files: { push: BOUND },
			send: async () => {
				if (fail) throw new PushPermanent("Telegram sendMessage: Bad Request");
				return { remoteId: "1" };
			},
		});
		t.push.enqueue(msg("a"), "k1");
		await t.tick();
		expect(t.state.outboxList()[0]).toMatchObject({ status: "failed" });
		fail = false;
		t.push.enqueue(msg("b"), "k2");
		await t.tick();
		await t.tick();
		expect(t.sent.map((s) => s.m.kind)).toEqual(["event", "system"]);
		expect(t.sent[1]?.m.body).toContain("Bad Request");
		await t.tick();
		expect(t.sent).toHaveLength(2);
	});

	test("without a bound chat the push fails with a clear error", async () => {
		const t = setup();
		t.push.enqueue(msg("a"), "k");
		await t.tick();
		const [row] = t.state.outboxList();
		expect(row?.status).toBe("failed");
		expect(row?.lastError).toContain("Telegram");
		expect(t.sent).toHaveLength(0);
	});
});

describe("binding via /start", () => {
	test("/start makes a push proposal; applying it binds the chat", async () => {
		const t = setup();
		await t.feed(start(5, OTHER));
		expect(t.state.kvGet("telegram:offset")).toBe("6");
		const bind = JSON.parse(t.state.kvGet("telegram:pending_bind") ?? "{}");
		const p = t.state.getProposal(bind.proposal_id);
		expect(p?.status).toBe("open");
		expect(p?.client).toBe("telegram");
		expect(p?.change).toMatchObject({
			target: "push",
			op: "set",
			values: { channels: { telegram: { chat_id: OTHER } } },
		});
		const shown = t.config.show({ targets: ["push"] }) as {
			pending_proposals: { proposal_id: string }[];
		};
		expect(shown.pending_proposals.map((x) => x.proposal_id)).toEqual([
			bind.proposal_id,
		]);
		await t.tick();
		expect(t.sent).toHaveLength(1);
		expect(t.sent[0]?.chatId).toBe(OTHER);
		expect(t.sent[0]?.m.body).toContain("对话里确认绑定");

		const r = await t.config.apply(bind.proposal_id, { scopes: "all" });
		expect(r.status).toBe("applied");
		expect(t.config.config().push.channels.telegram?.chat_id).toBe(OTHER);
		expect(yaml(t, "push")).toContain(OTHER);
		await t.tick();
		expect(t.sent.at(-1)?.chatId).toBe(OTHER);
		expect(t.sent.at(-1)?.m.body).toContain("绑定成功");
	});

	test("a second /start from the same chat reuses the open proposal", async () => {
		const t = setup();
		await t.feed(start(5, OTHER));
		await t.feed(start(6, OTHER));
		expect(t.state.listProposals(["open"])).toHaveLength(1);
	});

	test("once bound, other chats are ignored and only logged by their last 4 digits", async () => {
		const t = setup({ files: { push: BOUND } });
		await t.feed(start(7, OTHER));
		expect(t.state.listProposals(["open"])).toHaveLength(0);
		await t.tick();
		expect(t.sent).toHaveLength(0);
		expect(t.logs.join("\n")).toContain("…5666");
		expect(t.logs.join("\n")).not.toContain(OTHER);
	});

	test("the same update polled twice is handled once", async () => {
		const t = setup();
		await t.feed(start(5, OTHER));
		// crash before the offset was stored: the same update comes back
		t.state.kvSet("telegram:offset", "5");
		await t.feed(start(5, OTHER));
		expect(t.state.listProposals(["open"])).toHaveLength(1);
		await t.tick();
		await t.tick();
		expect(t.sent).toHaveLength(1);
		expect(t.offsets).toEqual([0, 5]);
	});
});

describe("confirm buttons", () => {
	test("Codex config_apply sends 确认/取消 buttons; 确认 applies it", async () => {
		const t = setup({ files: { push: BOUND } });
		const id = await awaiting(t);
		await t.tick();
		const m = t.sent[0]?.m;
		expect(m?.kind).toBe("confirm");
		expect(m?.buttons).toEqual([
			{ text: "确认", data: `cfm:${id}:yes` },
			{ text: "取消", data: `cfm:${id}:no` },
		]);
		expect(m?.body).toContain("monthly_usd");
		await t.feed(press(9, CHAT, `cfm:${id}:yes`));
		expect(t.state.getProposal(id)?.status).toBe("applied");
		expect(yaml(t, "limits")).toContain("monthly_usd: 50");
		expect(t.answers).toEqual([
			{ callbackId: "cb9", text: expect.stringContaining("已生效") },
		]);
	});

	test("取消 cancels it", async () => {
		const t = setup({ files: { push: BOUND } });
		const id = await awaiting(t);
		await t.feed(press(9, CHAT, `cfm:${id}:no`));
		expect(t.state.getProposal(id)?.status).toBe("cancelled");
		expect(t.answers[0]?.text).toContain("已取消");
		expect(yaml(t, "limits")).toBe("");
	});

	test("a press from another chat is ignored", async () => {
		const t = setup({ files: { push: BOUND } });
		const id = await awaiting(t);
		await t.feed(press(9, OTHER, `cfm:${id}:yes`));
		expect(t.state.getProposal(id)?.status).toBe("awaiting_confirmation");
		expect(t.answers).toEqual([]);
	});

	test("the same press delivered twice applies once", async () => {
		const t = setup({ files: { push: BOUND } });
		const id = await awaiting(t);
		await t.feed(press(9, CHAT, `cfm:${id}:yes`));
		t.state.kvSet("telegram:offset", "9");
		await t.feed(press(9, CHAT, `cfm:${id}:yes`));
		expect(t.answers).toHaveLength(1);
		const changes = readFileSync(
			join(t.home, "config", "changes.jsonl"),
			"utf8",
		)
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l))
			.filter((c) => c.file === "limits");
		expect(changes.map((c) => c.source)).toEqual(["telegram_confirm"]);
	});

	test("a late 确认 says the proposal expired", async () => {
		const t = setup({ files: { push: BOUND } });
		const id = await awaiting(t);
		t.advance(31 * 60);
		await t.feed(press(9, CHAT, `cfm:${id}:yes`));
		expect(t.answers[0]?.text).toContain("提议已过期，请重新提议");
		expect(t.state.getProposal(id)?.status).toBe("expired");
		expect(yaml(t, "limits")).toBe("");
	});

	test("already expired by housekeeping: same answer", async () => {
		const t = setup({ files: { push: BOUND } });
		const id = await awaiting(t);
		t.advance(31 * 60);
		t.state.expireProposals();
		await t.feed(press(9, CHAT, `cfm:${id}:yes`));
		expect(t.answers[0]?.text).toContain("提议已过期，请重新提议");
	});

	test("without a bound Telegram, Codex config_apply gets a clear error", async () => {
		const t = setup();
		const { proposal_id } = await t.config.propose(limits50, {
			scopes: "all",
			client: CODEX,
		});
		await expect(
			t.config.apply(proposal_id, { scopes: "all", client: CODEX }),
		).rejects.toThrow("Telegram");
		expect(t.state.getProposal(proposal_id)?.status).toBe("open");
	});
});

describe("push tester and push_test", () => {
	test("a proposal that changes the Telegram channel tries it", async () => {
		const t = setup();
		const r = await t.config.propose(
			{
				target: "push",
				op: "set",
				values: {
					channels: {
						telegram: { vault_entry: "telegram_bot", chat_id: OTHER },
					},
				},
			},
			{ scopes: "all" },
		);
		expect(r.preview.test).toMatchObject({ status: "ok" });
		expect(t.tests).toEqual([OTHER]);
	});

	test("a proposal that only changes quiet hours sends nothing", async () => {
		const t = setup({ files: { push: BOUND } });
		const r = await t.config.propose(
			{
				target: "push",
				op: "set",
				values: { quiet_hours: { start: "23:00", end: "07:00" } },
			},
			{ scopes: "all" },
		);
		expect(r.preview.test.status).toBe("ok");
		expect(t.tests).toEqual([]);
	});

	test("push_test sends a test message to the bound chat", async () => {
		const t = setup({ files: { push: BOUND } });
		const r = await callTool(t.ctx, "push_test", {}, "all");
		expect(r).toEqual({ ok: true, detail: "已发出测试消息" });
		expect(t.tests).toEqual([CHAT]);
	});

	test("push_test without a bound chat says how to bind", async () => {
		const t = setup();
		const r = (await callTool(t.ctx, "push_test", {}, "all")) as {
			ok: boolean;
			detail: string;
		};
		expect(r.ok).toBe(false);
		expect(r.detail).toContain("/start");
	});

	test("push_test is main-agent only", async () => {
		const t = setup({ files: { push: BOUND } });
		await expect(
			callTool(t.ctx, "push_test", {}, ["portfolio"]),
		).rejects.toBeInstanceOf(ToolError);
	});
});

describe("telegramApiBaseFromEnv", () => {
	test("only loopback http overrides are honoured", () => {
		expect(telegramApiBaseFromEnv({})).toBeUndefined();
		expect(
			telegramApiBaseFromEnv({ TELEGRAM_API_BASE: "http://127.0.0.1:8081" }),
		).toBe("http://127.0.0.1:8081");
		expect(
			telegramApiBaseFromEnv({ TELEGRAM_API_BASE: "http://localhost:9" }),
		).toBe("http://localhost:9");
		expect(() =>
			telegramApiBaseFromEnv({ TELEGRAM_API_BASE: "https://evil.example" }),
		).toThrow();
	});
});

describe("poll without a bot token", () => {
	test("is quiet when Telegram is not configured, logged once when it is", async () => {
		const { MissingSecret } = await import("../src/secrets.js");
		for (const [files, logged] of [
			[{}, false],
			[{ push: BOUND }, true],
		] as const) {
			const t = setup({ files });
			const logs: string[] = [];
			const p = new PushService({
				state: t.state,
				clock: () => NOW,
				config: t.config,
				poll: async () => {
					throw new MissingSecret("telegram_bot");
				},
				log: (l) => logs.push(l),
			});
			expect(await p.pollOnce()).toBe("no_token");
			expect(await p.pollOnce()).toBe("no_token");
			expect(logs.length).toBe(logged ? 1 : 0);
			await p.close();
		}
	});
});
