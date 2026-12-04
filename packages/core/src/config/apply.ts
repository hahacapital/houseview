import { randomBytes } from "node:crypto";
import {
	CONFIG_FILE_NAMES,
	type ConfigChange,
	type ConfigFileName,
	type ProposalPreview,
} from "@houseview/protocol";
import { Document } from "yaml";
import { spendSummary } from "../runner/spend.js";
import type { Proposal } from "../state/store.js";
import { isoUtc } from "../time.js";
import { ToolArgError, type ToolCaller, ToolFailed } from "../tools/context.js";
import {
	type ChangeRecord,
	type ChangeSource,
	readChanges,
} from "./changes.js";
import { monthlyEstimate, usd } from "./cost.js";
import { headLines, unifiedDiff } from "./preview.js";
import {
	applyFileChange,
	type ExternalChange,
	isFileChange,
} from "./propose.js";
import { describeCron, nextFires } from "./schedule.js";
import type { ConfigService, NextRun } from "./service.js";
import { ABSENT, type ChangeMeta, defaultsFor, isConfigFile } from "./store.js";

/**
 * MCP clientInfo.name of harnesses that cannot ask the user before one
 * particular tool. Empty: the B3 probe (test/fixtures/CODEX-CONFIRM-PROBE.md)
 * found Codex 0.173 honours `approval_mode = "prompt"` per MCP tool.
 */
export const CLIENTS_WITHOUT_TOOL_CONFIRM: readonly string[] = [];

/** What ConfirmGateway.request gets: enough to show the user and the id for the buttons. */
export interface PendingConfirmation {
	proposal_id: string;
	/** Chinese one-liner, e.g. "修改花费和次数上限" or "撤销改动 change_…". */
	action: string;
	/** The preview summary (or the undo description) to show as the message body. */
	summary: string;
	expires_at: string;
	client: string | null;
}

/**
 * Asks the user to confirm outside the harness (D2: a Telegram message with
 * 确认 / 取消 buttons whose callbacks call svc.applyConfirmed / svc.cancel).
 */
export interface ConfirmGateway {
	request(p: PendingConfirmation): { via: string } | Promise<{ via: string }>;
}

/** An undo waiting for confirmation is stored as a proposal with this change. */
interface UndoChange {
	target: "undo";
	change_id: string;
}
type StoredChange = ConfigChange | UndoChange;
interface StoredPreview extends Partial<ProposalPreview> {
	action?: string;
	after_hashes?: Record<string, string>;
}

export type ApplyResult =
	| { status: "applied"; change_id: string; effective: NextRun[] }
	| { status: "awaiting_confirmation"; via: string; proposal_id: string };

export type UndoResult =
	| {
			status: "undone";
			change_id: string;
			undid: {
				change_id: string;
				file: string;
				source: ChangeSource;
				at: string;
			};
	  }
	| { status: "awaiting_confirmation"; via: string; proposal_id: string };

const OPEN = ["open"] as const;
const PENDING = ["open", "awaiting_confirmation"] as const;

function expired(svc: ConfigService, p: Proposal): boolean {
	return isoUtc(svc.now()) >= p.expiresAt;
}

function staleResource(svc: ConfigService, p: Proposal): string | undefined {
	for (const [res, h] of Object.entries(p.baseHashes)) {
		let cur: string;
		try {
			cur = svc.hashOf(res);
		} catch (e) {
			// A resource that cannot be read now (a locked vault) says why itself.
			if (e instanceof ToolFailed) throw e;
			return res;
		}
		if (cur !== h) return res;
	}
	return undefined;
}

function staleText(res: string): string {
	return `配置在提议之后被改过（${isConfigFile(res) ? `${res}.yaml` : res}），这条提议已取消，请重新提议`;
}

/** Steps 1 and 2 of config_apply: the proposal exists, is open and current. */
function checkOpen(svc: ConfigService, id: string): Proposal {
	const p = svc.state.getProposal(id);
	if (p === null) throw new ToolArgError(`没有这条提议：${id.slice(0, 80)}`);
	if (p.status === "applied") throw new ToolArgError("这条提议已经生效过了");
	if (p.status === "cancelled")
		throw new ToolArgError("这条提议已取消，请重新提议");
	if (p.status === "awaiting_confirmation")
		throw new ToolArgError("这条提议在等你在 Telegram 上确认");
	if (p.status === "expired" || expired(svc, p)) {
		svc.state.proposalTransition(id, [...OPEN], "expired");
		throw new ToolFailed("提议已过期，请重新提议");
	}
	return p;
}

function checkCurrent(svc: ConfigService, p: Proposal): void {
	const res = staleResource(svc, p);
	if (res !== undefined) {
		svc.state.proposalTransition(p.id, [...PENDING], "cancelled");
		throw new ToolFailed(staleText(res));
	}
}

/** Hand the proposal to the confirm gateway (〔我定〕4). */
async function askGateway(
	svc: ConfigService,
	p: Proposal,
): Promise<{
	status: "awaiting_confirmation";
	via: string;
	proposal_id: string;
}> {
	const g = svc.confirmGateway;
	if (g === undefined)
		throw new ToolFailed(
			"这个客户端（Codex）不能按工具弹窗确认，确认要先配好 Telegram，或在 Claude Code 里确认",
		);
	const pv = p.preview as StoredPreview;
	if (!svc.state.proposalTransition(p.id, ["open"], "awaiting_confirmation"))
		throw new ToolArgError("这条提议已经在处理了");
	try {
		const r = await g.request({
			proposal_id: p.id,
			action: pv.action ?? "",
			summary: pv.summary ?? pv.action ?? "",
			expires_at: p.expiresAt,
			client: p.client,
		});
		return { status: "awaiting_confirmation", via: r.via, proposal_id: p.id };
	} catch (e) {
		svc.state.proposalTransition(p.id, ["awaiting_confirmation"], "open");
		throw e instanceof ToolFailed || e instanceof ToolArgError
			? e
			: new ToolFailed("确认消息没发出去，请稍后再试，或在 Claude Code 里确认");
	}
}

function needsGateway(svc: ConfigService, caller: ToolCaller): boolean {
	return (
		caller.client !== undefined &&
		svc.clientsWithoutToolConfirm.includes(caller.client)
	);
}

/** config_apply. */
export async function applyProposal(
	svc: ConfigService,
	id: string,
	caller: ToolCaller,
): Promise<ApplyResult> {
	const p = checkOpen(svc, id);
	checkCurrent(svc, p);
	if (needsGateway(svc, caller)) return askGateway(svc, p);
	return carryOut(svc, p, "proposal");
}

/**
 * A confirmation from outside the harness (D2's Telegram 确认 button): the
 * proposal must be waiting for one and its files unchanged; expiry is not
 * checked, the user answered the message they were shown.
 */
export function applyConfirmed(
	svc: ConfigService,
	id: string,
	source: Extract<ChangeSource, "telegram_confirm">,
): ApplyResult | UndoResult {
	const p = svc.state.getProposal(id);
	if (p === null) throw new ToolArgError(`没有这条提议：${id.slice(0, 80)}`);
	if (p.status !== "awaiting_confirmation")
		throw new ToolArgError("这条提议不在等待确认");
	checkCurrent(svc, p);
	const change = p.change as StoredChange;
	if (change.target === "undo") {
		const r = undoNow(svc, change.change_id, source);
		svc.state.proposalTransition(id, ["awaiting_confirmation"], "applied");
		return r;
	}
	return carryOut(svc, p, source);
}

/** D2's 取消 button. */
export function cancelProposal(svc: ConfigService, id: string): boolean {
	return svc.state.proposalTransition(id, [...PENDING], "cancelled");
}

/**
 * Step 4: write the file (or run the target's handler), append changes.jsonl,
 * then mark the proposal applied. Synchronous from the checks on, so no other
 * apply can interleave. A crash after the write is caught at the next start by
 * recoveryNote.
 */
function carryOut(
	svc: ConfigService,
	p: Proposal,
	source: Extract<ChangeSource, "proposal" | "telegram_confirm">,
): ApplyResult {
	const change = p.change as ConfigChange;
	const meta: ChangeMeta = { source, proposal_id: p.id };
	let rec: ChangeRecord;
	if (isFileChange(change)) {
		const a = applyFileChange(svc.config(), change);
		rec = svc.store.write(a.file, a.value, meta);
	} else {
		const h = svc.targetHandler(change.target);
		if (h === undefined)
			throw new ToolFailed(`${change.target} 这类改动现在接不上，请重新提议`);
		rec = h.apply(change as ExternalChange, meta, svc);
	}
	svc.state.proposalTransition(p.id, [...PENDING], "applied");
	const pv = p.preview as StoredPreview;
	return {
		status: "applied",
		change_id: rec.id,
		effective: pv.next_runs ?? [],
	};
}

/**
 * For ConfigStore.load: a hand edit whose hash equals what a pending proposal
 * would have written is that proposal's apply, interrupted between writing the
 * file and recording it. Marks the proposal applied and names it in the record.
 */
export function recoveryNote(
	svc: ConfigService,
	file: ConfigFileName,
	hash: string,
): { note: string; proposal_id: string } | undefined {
	for (const p of svc.state.listProposals([...PENDING])) {
		const pv = p.preview as StoredPreview;
		if (pv.after_hashes?.[file] !== hash) continue;
		svc.state.proposalTransition(p.id, [...PENDING], "applied");
		return {
			proposal_id: p.id,
			note: `提议 ${p.id} 写入文件后、记录改动前中断，启动时按手改补记`,
		};
	}
	return undefined;
}

// ---- config_undo ----

function undoTarget(
	all: ChangeRecord[],
	changeId: string | undefined,
): ChangeRecord {
	const undone = new Set(
		all.flatMap((c) => (c.undo_of !== undefined ? [c.undo_of] : [])),
	);
	if (changeId !== undefined) {
		const r = all.find((c) => c.id === changeId);
		if (r === undefined)
			throw new ToolArgError(`没有这条改动：${changeId.slice(0, 80)}`);
		if (r.source === "undo") throw new ToolArgError("撤销记录本身不能再撤销");
		if (undone.has(r.id)) throw new ToolArgError("这条改动已经撤销过了");
		return r;
	}
	for (let i = all.length - 1; i >= 0; i--) {
		const r = all[i] as ChangeRecord;
		if (r.source !== "undo" && !undone.has(r.id)) return r;
	}
	throw new ToolArgError("没有可以撤销的改动");
}

/** Same content as the record's after, compared by hash, else by value. */
function stillAsRecorded(svc: ConfigService, r: ChangeRecord): boolean {
	if (svc.hashOf(r.file) === r.after_sha256) return true;
	// Same content in other formatting (e.g. a hand edit rewritten by a later undo).
	if (!isConfigFile(r.file) || r.source === "invalid_manual_edit") return false;
	if (r.after_sha256 === ABSENT) return false;
	const cur = svc.store.readFile(r.file);
	if (!cur.ok) return false;
	try {
		return (
			svc.store.render(r.file, cur.value) === svc.store.render(r.file, r.after)
		);
	} catch {
		return false;
	}
}

function undoNow(
	svc: ConfigService,
	changeId: string | undefined,
	source: Extract<ChangeSource, "proposal" | "telegram_confirm">,
): UndoResult {
	const r = undoTarget(readChanges(svc.store.home), changeId);
	if (!isConfigFile(r.file) && svc.resource(r.file) === undefined)
		throw new ToolFailed(`这条改动（${r.file}）不能撤销`);
	if (!stillAsRecorded(svc, r))
		throw new ToolFailed(
			`${isConfigFile(r.file) ? `${r.file}.yaml` : r.file} 在这条改动之后还有改动，请先撤销更新的那条`,
		);
	const meta: ChangeMeta = {
		source: "undo",
		undo_of: r.id,
		...(source === "telegram_confirm" && { note: "在 Telegram 上确认" }),
	};
	let rec: ChangeRecord;
	if (isConfigFile(r.file)) {
		rec =
			r.before_sha256 === ABSENT
				? svc.store.remove(r.file, meta)
				: svc.store.write(r.file, r.before ?? defaultsFor(r.file), meta);
	} else rec = svc.resource(r.file)?.undo(r, meta, svc) as ChangeRecord;
	return {
		status: "undone",
		change_id: rec.id,
		undid: { change_id: r.id, file: r.file, source: r.source, at: r.at },
	};
}

/** config_undo: the given change, or the latest one not undone yet. */
export async function undoChange(
	svc: ConfigService,
	changeId: string | undefined,
	caller: ToolCaller,
): Promise<UndoResult> {
	if (!needsGateway(svc, caller)) return undoNow(svc, changeId, "proposal");
	// Check now so the user is not asked to confirm an undo that cannot run.
	const r = undoTarget(readChanges(svc.store.home), changeId);
	if (!stillAsRecorded(svc, r))
		throw new ToolFailed("在这条改动之后还有改动，请先撤销更新的那条");
	const id = `proposal_${randomBytes(6).toString("hex")}`;
	const action = `撤销改动 ${r.id}（${r.file}，${r.at}）`;
	const expires = isoUtc(svc.now().plus({ minutes: 30 }));
	svc.state.proposalPut({
		id,
		change: { target: "undo", change_id: r.id } satisfies UndoChange,
		preview: { action, summary: `${action}\n${diffOf(r, 20)}` },
		baseHashes: { [r.file]: svc.hashOf(r.file) },
		client: caller.client ?? null,
		expiresAt: expires,
	});
	return askGateway(svc, svc.state.getProposal(id) as Proposal);
}

// ---- config_history ----

function asYaml(v: unknown): string {
	if (v !== null && typeof v === "object" && "unparsed" in v)
		return String((v as { unparsed: unknown }).unparsed);
	return new Document(v).toString({ lineWidth: 0 });
}

function diffOf(r: ChangeRecord, lines: number): string {
	const before = r.before_sha256 === ABSENT ? "" : asYaml(r.before);
	const after = r.after_sha256 === ABSENT ? "" : asYaml(r.after);
	return headLines(unifiedDiff(before, after), lines);
}

export function history(
	svc: ConfigService,
	o: { limit?: number; file?: string },
): { changes: Record<string, unknown>[] } {
	const all = readChanges(svc.store.home);
	const undoneBy = new Map(
		all.flatMap((c) => (c.undo_of !== undefined ? [[c.undo_of, c.id]] : [])),
	);
	const out = all
		.filter((c) => o.file === undefined || c.file === o.file)
		.reverse()
		.slice(0, o.limit ?? 20)
		.map((c) => ({
			change_id: c.id,
			at: c.at,
			file: c.file,
			source: c.source,
			...(c.proposal_id !== undefined && { proposal_id: c.proposal_id }),
			...(c.undo_of !== undefined && { undo_of: c.undo_of }),
			...(undoneBy.has(c.id) && { undone_by: undoneBy.get(c.id) }),
			...(c.note !== undefined && { note: c.note }),
			diff: diffOf(c, 20),
		}));
	return { changes: out };
}

// ---- config_show ----

const tail4 = (id: string) => `…${id.slice(-4)}`;

export function show(
	svc: ConfigService,
	o: { targets?: ConfigFileName[] },
): Record<string, unknown> {
	const cfg = svc.config();
	const want = new Set(o.targets ?? CONFIG_FILE_NAMES);
	const out: Record<string, unknown> = {};
	const now = svc.now();
	if (want.has("schedules")) {
		const tz = cfg.schedules.timezone ?? svc.localZone;
		const items = cfg.schedules.items.map((s) => {
			const next = s.enabled ? nextFires(s.cron, tz, now, 1)[0] : undefined;
			return {
				...s,
				describe: describeCron(s.cron),
				next_run:
					next === undefined
						? null
						: { local: next.toFormat("yyyy-MM-dd HH:mm"), utc: isoUtc(next) },
			};
		});
		out.schedules = {
			timezone: tz,
			timezone_is_local: cfg.schedules.timezone === undefined,
			items,
			summary:
				items.length === 0
					? ["没有定时任务"]
					: items.map(
							(s) =>
								`${s.id}：${s.kind === "brief" ? "简报" : "固定流程"}，${s.describe}（${tz}）${s.enabled ? `，下次 ${s.next_run?.local}` : "，已停用"}`,
						),
		};
	}
	if (want.has("rules"))
		out.rules = {
			items: cfg.rules.items,
			summary:
				cfg.rules.items.length === 0
					? ["没有规则提醒"]
					: cfg.rules.items.map(
							(r) =>
								`${r.id}：${r.asset} ${r.signal}${r.params ? ` ${JSON.stringify(r.params)}` : ""}，${r.notify === "flip" ? "变化时提醒" : "成立就提醒"}${r.enabled ? "" : "，已停用"}`,
						),
		};
	if (want.has("push")) {
		const tg = cfg.push.channels.telegram;
		const value = structuredClone(cfg.push);
		if (value.channels.telegram?.chat_id)
			value.channels.telegram.chat_id = tail4(value.channels.telegram.chat_id);
		const summary = [
			tg === undefined
				? "Telegram：没配置"
				: tg.chat_id === null
					? `Telegram：bot 用 Vault 条目 ${tg.vault_entry}，还没绑定（给 bot 发 /start）`
					: `Telegram：已绑定（chat ${tail4(tg.chat_id)}）`,
			cfg.push.quiet_hours
				? `静默时段 ${cfg.push.quiet_hours.start}–${cfg.push.quiet_hours.end}`
				: "没有静默时段",
			cfg.push.event_alerts.enabled
				? `事件提醒：开，涨跌 ≥ ${cfg.push.event_alerts.move_pct}%`
				: "事件提醒：关",
		];
		out.push = { value, summary };
	}
	if (want.has("limits")) {
		const l = cfg.limits;
		const spent = spendSummary({
			state: svc.state,
			cfg,
			localZone: svc.localZone,
			now,
		});
		out.limits = {
			value: l,
			spent_this_month: {
				month: spent.month,
				total_usd: spent.total_usd,
				remaining_usd: spent.remaining_usd,
				estimated: true,
			},
			summary: [
				`每次无人值守运行最多 $${l.per_run_usd}、${l.wall_clock_min} 分钟；每月最多 $${l.monthly_usd}`,
				`本月（${spent.month}）已花 $${spent.total_usd.value}（估算），还剩 $${spent.remaining_usd.value}`,
				`无人值守运行用 ${l.harness}${l.model ? `，模型 ${l.model}` : "，默认模型"}`,
				`Codex 每次最多 ${l.codex_tokens_per_run} token；每天事件唤醒最多 ${l.daily_wakeups} 次、推送最多 ${l.daily_pushes} 条`,
				`计费：${l.auth === "subscription" ? "订阅额度" : "API key"}；环境变量密钥：${l.env_secrets ? "允许" : "不允许"}`,
			],
		};
	}
	if (want.has("sources"))
		out.sources = {
			value: cfg.sources,
			summary: [
				`模拟券商场景：${cfg.sources.mock_scenario ?? "默认"}`,
				`额外标的：${cfg.sources.extra_symbols?.join("、") || "无"}；FRED 序列：${cfg.sources.fred?.join("、") || "无"}`,
				`agent 连接器：${cfg.sources.agent_connectors.map((c) => `${c.id}${c.enabled ? "" : "（停用）"}`).join("、") || "无"}`,
			],
		};
	const est = monthlyEstimate(cfg, svc.state, now, svc.localZone);
	out.monthly_estimate = {
		usd: usd(est.usd),
		basis: est.basis,
		label: "估算",
	};
	out.errors = svc.store.errors();
	out.pending_proposals = pendingProposals(svc);
	return out;
}

/** Open and awaiting proposals, newest first; expired ones are marked so on the way. */
export function pendingProposals(
	svc: ConfigService,
): Record<string, unknown>[] {
	const out: Record<string, unknown>[] = [];
	for (const p of svc.state.listProposals([...PENDING])) {
		if (p.status === "open" && expired(svc, p)) {
			svc.state.proposalTransition(p.id, ["open"], "expired");
			continue;
		}
		const pv = p.preview as StoredPreview;
		out.push({
			proposal_id: p.id,
			status: p.status,
			action: pv.action ?? "",
			summary: pv.summary ?? "",
			expires_at: p.expiresAt,
			client: p.client,
		});
	}
	return out;
}
