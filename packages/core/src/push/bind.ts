import type { ConfigChange } from "@houseview/protocol";
import type { InboxRow } from "../state/queues.js";
import type { Proposal } from "../state/store.js";
import { isoUtc } from "../time.js";
import { ToolArgError, ToolFailed } from "../tools/context.js";
import type { PushService } from "./service.js";
import type { TgUpdate } from "./telegram.js";

/** Inbox source of Telegram updates; event key `update:<update_id>`. */
export const TELEGRAM_SOURCE = "telegram";
/** kv: the getUpdates offset to ask for next. */
export const KV_OFFSET = "telegram:offset";
/** kv: the latest binding proposal, {proposal_id, chat_id}. */
export const KV_PENDING_BIND = "telegram:pending_bind";
/** Vault entry the binding proposal names when push.yaml has no Telegram yet. */
export const DEFAULT_BOT_ENTRY = "telegram_bot";

const CONFIRM_RE = /^cfm:([A-Za-z0-9_-]{1,48}):(yes|no)$/;
const START_RE = /^\/start(?:@\w+)?(?:\s|$)/;

export const confirmData = (proposalId: string, yes: boolean) =>
	`cfm:${proposalId}:${yes ? "yes" : "no"}`;

/** Last 4 digits only: logs never carry a full chat id. */
export const tail4 = (chatId: string) => `…${chatId.slice(-4)}`;

/** Handles one claimed `telegram` inbox row. Throws to mark the row failed. */
export async function handleTelegramRow(
	svc: PushService,
	row: InboxRow,
): Promise<void> {
	const u = row.payload as TgUpdate;
	const bound = svc.boundChat();
	if (bound !== null && u.chatId !== bound) {
		svc.log(
			`忽略来自 chat ${tail4(u.chatId)} 的 Telegram 消息：已绑定别的 chat`,
		);
		return;
	}
	if (u.kind === "message") return onMessage(svc, u, bound);
	if (bound === null) {
		svc.log(`忽略来自 chat ${tail4(u.chatId)} 的按钮：Telegram 还没绑定`);
		return;
	}
	return onCallback(svc, u);
}

async function onMessage(
	svc: PushService,
	u: Extract<TgUpdate, { kind: "message" }>,
	bound: string | null,
): Promise<void> {
	if (!START_RE.test(u.text)) return;
	if (bound === u.chatId) {
		reply(svc, u, "这个 chat 已经绑定好了，Houseview 的推送会发到这里。");
		return;
	}
	const id = openBindProposal(svc, u.chatId)?.id ?? (await proposeBind(svc, u));
	svc.state.kvSet(
		KV_PENDING_BIND,
		JSON.stringify({ proposal_id: id, chat_id: u.chatId }),
	);
	reply(
		svc,
		u,
		"收到 /start。请回到和 Houseview 的对话里确认绑定（对 agent 说“确认 Telegram 绑定”），30 分钟内有效。确认之前这里不会收到推送。",
	);
}

async function proposeBind(
	svc: PushService,
	u: Extract<TgUpdate, { kind: "message" }>,
): Promise<string> {
	const tg = svc.config.config().push.channels.telegram;
	const change: ConfigChange = {
		target: "push",
		op: "set",
		values: {
			channels: {
				telegram:
					tg === undefined
						? { vault_entry: DEFAULT_BOT_ENTRY, chat_id: u.chatId }
						: { chat_id: u.chatId },
			},
		},
	};
	const r = await svc.config.propose(change, {
		scopes: "all",
		client: "telegram",
	});
	svc.log(
		`chat ${tail4(u.chatId)} 发来 /start，已生成绑定提议 ${r.proposal_id}`,
	);
	return r.proposal_id;
}

/** An open, unexpired binding proposal for this chat (a repeated /start reuses it). */
function openBindProposal(svc: PushService, chatId: string): Proposal | null {
	const now = isoUtc(svc.now());
	for (const p of svc.state.listProposals(["open"])) {
		const c = p.change as ConfigChange;
		if (
			c.target === "push" &&
			c.op === "set" &&
			c.values.channels?.telegram?.chat_id === chatId &&
			p.expiresAt > now
		)
			return p;
	}
	return null;
}

function reply(
	svc: PushService,
	u: Extract<TgUpdate, { kind: "message" }>,
	body: string,
): void {
	svc.enqueue(
		{ kind: "system", title: "Houseview", body },
		`tg-reply:${u.updateId}`,
		{ to: u.chatId },
	);
}

async function onCallback(
	svc: PushService,
	u: Extract<TgUpdate, { kind: "callback" }>,
): Promise<void> {
	const m = CONFIRM_RE.exec(u.data);
	const text =
		m === null
			? "这个按钮已经失效"
			: m[2] === "yes"
				? confirm(svc, m[1] as string)
				: decline(svc, m[1] as string);
	try {
		await svc.channelFor(u.chatId).answerCallback?.(u.callbackId, text);
	} catch (e) {
		svc.log(`按钮回显没发出去：${e instanceof Error ? e.message : String(e)}`);
	}
}

/**
 * The 确认 button. Past its deadline the proposal is expired here even if
 * housekeeping has not run yet, so a late press always gets the same answer.
 */
function confirm(svc: PushService, id: string): string {
	const done = settled(svc, id);
	if (done !== null) return done;
	const p = svc.state.getProposal(id) as Proposal;
	if (p.status === "open")
		return "这条提议没有在等 Telegram 确认，请在对话里确认";
	try {
		svc.config.applyConfirmed(id, "telegram_confirm");
		return "已确认，改动已生效";
	} catch (e) {
		if (e instanceof ToolFailed || e instanceof ToolArgError) return e.message;
		throw e;
	}
}

function decline(svc: PushService, id: string): string {
	const done = settled(svc, id);
	if (done !== null) return done;
	return svc.config.cancel(id)
		? "已取消，改动没有生效"
		: "这条提议已经处理过了";
}

/** The answer for a proposal that can no longer be confirmed, or null. */
function settled(svc: PushService, id: string): string | null {
	const p = svc.state.getProposal(id);
	if (p === null) return "没有这条提议";
	if (p.status === "applied") return "这条提议已经生效过了";
	if (p.status === "cancelled") return "这条提议已取消";
	if (p.status === "expired" || isoUtc(svc.now()) >= p.expiresAt) {
		svc.state.proposalTransition(
			id,
			["open", "awaiting_confirmation"],
			"expired",
		);
		return "提议已过期，请重新提议";
	}
	return null;
}
