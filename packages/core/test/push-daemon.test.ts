import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	test,
	vi,
} from "vitest";
import { ConfigService } from "../src/config/service.js";
import { rpc } from "../src/daemon/client.js";
import { type Daemon, startDaemon } from "../src/daemon/server.js";
import type { DaemonServices } from "../src/daemon/services.js";
import { filesContaining } from "./support/secret-grep.js";

/**
 * The Telegram fallback end to end in a real daemon (DEFAULT_MODULES push,
 * real D1 client, real dispatcher), Telegram faked with msw: /start binds the
 * chat, then a Codex config_apply is confirmed with the 确认 button.
 */
const TOKEN = "123456:hv-test-secret-0123456789";
const CHAT = "987654321";
const CODEX = "codex-mcp-client";

type Call = { method: string; body: Record<string, unknown> };
let calls: Call[] = [];
let updates: unknown[] = [];
let nextUpdate = 1;

const server = setupServer(
	http.post(/^https:\/\/api\.telegram\.org\/bot[^/]+\/\w+$/, async (ctx) => {
		const url = ctx.request.url;
		const method = url.slice(url.lastIndexOf("/") + 1);
		const body = (await ctx.request.json()) as Record<string, unknown>;
		calls.push({ method, body });
		if (method === "getUpdates") {
			const offset = Number(body.offset ?? 0);
			const ready = (updates as { update_id: number }[]).filter(
				(u) => u.update_id >= offset,
			);
			if (ready.length === 0) await new Promise((r) => setTimeout(r, 30));
			return HttpResponse.json({ ok: true, result: ready });
		}
		if (method === "getMe")
			return HttpResponse.json({ ok: true, result: { username: "hv_bot" } });
		return HttpResponse.json({
			ok: true,
			result: method === "sendMessage" ? { message_id: calls.length } : true,
		});
	}),
);

beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterAll(() => server.close());

let home: string;
let daemon: Daemon | undefined;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "hv-pushd-"));
	calls = [];
	updates = [];
	nextUpdate = 1;
	vi.stubEnv("TELEGRAM_BOT_TOKEN", TOKEN);
});
afterEach(async () => {
	await daemon?.close();
	daemon = undefined;
	vi.unstubAllEnvs();
	expect(filesContaining(home, TOKEN)).toEqual([]);
	rmSync(home, { recursive: true, force: true });
});

function tgUpdate(u: Record<string, unknown>): void {
	updates.push({ update_id: nextUpdate++, ...u });
}

async function until<T>(
	f: () => T | undefined | null | false,
	ms = 8000,
): Promise<T> {
	const end = Date.now() + ms;
	for (;;) {
		const v = f();
		if (v) return v;
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 25));
	}
}

// biome-ignore lint/suspicious/noExplicitAny: rpc results are loose JSON
type Loose = Record<string, any>;
const tool = async (name: string, args: object, client?: string) =>
	(
		(await rpc(home, "tools.call", {
			name,
			arguments: args,
			...(client ? { client } : {}),
		})) as Loose
	).result as Loose;

test("bind with /start, then confirm a Codex change with the Telegram button", async () => {
	let svc: DaemonServices | undefined;
	daemon = await startDaemon({
		home,
		clock: () => DateTime.utc(),
		services: {
			web: undefined,
			config: (s: DaemonServices) => {
				svc = s;
				return new ConfigService({
					home: s.runtime.home,
					clock: s.runtime.clock,
					state: s.state,
					ctx: s.ctx,
					clientsWithoutToolConfirm: [CODEX],
				});
			},
		},
	});
	expect(svc?.push).toBeDefined();

	// 1. /start from the user's chat: a binding proposal shows up in config_show
	tgUpdate({ message: { chat: { id: Number(CHAT) }, text: "/start" } });
	const proposal = await (async () => {
		const end = Date.now() + 8000;
		for (;;) {
			const shown = await tool("config_show", { targets: ["push"] });
			const p = (shown.pending_proposals as Loose[])[0];
			if (p) return p;
			if (Date.now() > end) throw new Error("no binding proposal");
			await new Promise((r) => setTimeout(r, 50));
		}
	})();
	expect(proposal.client).toBe("telegram");
	await until(() =>
		calls.find(
			(c) =>
				c.method === "sendMessage" &&
				String(c.body.text).includes("确认绑定") &&
				c.body.chat_id === CHAT,
		),
	);

	// 2. the user confirms in the conversation (Claude Code: no gateway)
	const applied = await tool("config_apply", {
		proposal_id: proposal.proposal_id,
	});
	expect(applied.status).toBe("applied");
	expect(readFileSync(join(home, "config", "push.yaml"), "utf8")).toContain(
		CHAT,
	);
	await until(() =>
		calls.find(
			(c) =>
				c.method === "sendMessage" && String(c.body.text).includes("绑定成功"),
		),
	);
	expect((await tool("push_test", {})).ok).toBe(true);

	// 3. Codex applies a change: it waits for the Telegram button
	const p2 = await tool(
		"config_propose",
		{ change: { target: "limits", op: "set", values: { monthly_usd: 20 } } },
		CODEX,
	);
	const r2 = await tool("config_apply", { proposal_id: p2.proposal_id }, CODEX);
	expect(r2).toMatchObject({
		status: "awaiting_confirmation",
		via: "telegram",
	});
	const confirmMsg = await until(() =>
		calls.find((c) => c.method === "sendMessage" && c.body.reply_markup),
	);
	const keyboard = (confirmMsg.body.reply_markup as Loose).inline_keyboard[0];
	expect(keyboard.map((b: Loose) => b.callback_data)).toEqual([
		`cfm:${p2.proposal_id}:yes`,
		`cfm:${p2.proposal_id}:no`,
	]);
	tgUpdate({
		callback_query: {
			id: "cbq1",
			from: { id: Number(CHAT) },
			message: { chat: { id: Number(CHAT) } },
			data: `cfm:${p2.proposal_id}:yes`,
		},
	});
	const ack = await until(() =>
		calls.find((c) => c.method === "answerCallbackQuery"),
	);
	expect(ack.body).toMatchObject({
		callback_query_id: "cbq1",
		text: expect.stringContaining("已生效"),
	});
	expect(readFileSync(join(home, "config", "limits.yaml"), "utf8")).toContain(
		"monthly_usd: 20",
	);
	// the offset moved past every update (on the poll after the callback)
	await until(() =>
		calls.find(
			(c) => c.method === "getUpdates" && Number(c.body.offset) === nextUpdate,
		),
	);
}, 30_000);

test("getUpdates errors back off and the loop keeps going", async () => {
	let n = 0;
	server.use(
		http.post(/\/getUpdates$/, () => {
			n++;
			return n <= 2
				? HttpResponse.json(
						{ ok: false, error_code: 409, description: "Conflict" },
						{ status: 409 },
					)
				: HttpResponse.json({ ok: true, result: [] });
		}),
	);
	const { PushService } = await import("../src/push/service.js");
	const { StateStore } = await import("../src/state/store.js");
	const clock = () => DateTime.utc();
	const state = new StateStore(join(home, "state.sqlite"), clock);
	const config = new ConfigService({ home, clock, state });
	const logs: string[] = [];
	const push = new PushService({
		state,
		clock,
		config,
		log: (l) => logs.push(l),
		backoffMs: { min: 10, max: 20 },
		minPollMs: 10,
	});
	push.start();
	await until(() => n >= 4);
	await push.close();
	config.close();
	state.close();
	expect(logs.join("\n")).toContain("Conflict");
	expect(logs.join("\n")).not.toContain(TOKEN);
});
