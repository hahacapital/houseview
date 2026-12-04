import {
	CONFIG_FILE_SCHEMAS,
	type ConfigChange,
	type ConfigFileName,
	type ConfigSnapshot,
	type LimitsFile,
} from "@houseview/protocol";
import { ToolArgError } from "../tools/context.js";
import { CronError, checkCron } from "./schedule.js";

/** A change to one of the config files (the targets B owns). */
export type FileChange = Extract<
	ConfigChange,
	{
		target:
			| "schedules"
			| "rules"
			| "sources.agent_connectors"
			| "push"
			| "limits"
			| "sources";
	}
>;
/** A change carried out by a registered target handler (C5, I2). */
export type ExternalChange = Exclude<ConfigChange, FileChange>;

export function isFileChange(c: ConfigChange): c is FileChange {
	return "op" in c;
}

const FILE_OF: Record<FileChange["target"], ConfigFileName> = {
	schedules: "schedules",
	rules: "rules",
	"sources.agent_connectors": "sources",
	push: "push",
	limits: "limits",
	sources: "sources",
};

const LIST_LABEL: Record<string, string> = {
	schedules: "定时任务",
	rules: "规则提醒",
	"sources.agent_connectors": "agent 连接器",
};

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain =>
	v !== null && typeof v === "object" && !Array.isArray(v);

/** Merge `patch` into `base`: objects key by key, null deletes, the rest replaces. */
export function mergeSet(base: Plain, patch: Plain): Plain {
	const out: Plain = { ...base };
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) continue;
		if (v === null) delete out[k];
		else if (isPlain(v) && isPlain(out[k])) out[k] = mergeSet(out[k], v);
		else out[k] = v;
	}
	return out;
}

export interface AppliedChange {
	file: ConfigFileName;
	/** The whole file after the change, validated. */
	value: unknown;
	/** Chinese one-liner: 新增定时任务 morning / 修改花费上限 ... */
	action: string;
	/** For list upserts: the item id. */
	id?: string;
}

function zodText(e: { issues: { path: PropertyKey[]; message: string }[] }) {
	return e.issues
		.slice(0, 5)
		.map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
		.join("; ");
}

function listOf(cfg: ConfigSnapshot, target: string): { id: string }[] {
	if (target === "schedules") return cfg.schedules.items;
	if (target === "rules") return cfg.rules.items;
	return cfg.sources.agent_connectors;
}

function withList(
	cfg: ConfigSnapshot,
	target: string,
	items: { id: string }[],
): unknown {
	if (target === "schedules") return { ...cfg.schedules, items };
	if (target === "rules") return { ...cfg.rules, items };
	return { ...cfg.sources, agent_connectors: items };
}

/**
 * Apply a file change to a copy of `cfg` and validate the whole file.
 * Throws ToolArgError (invalid_args) with a readable reason.
 */
export function applyFileChange(
	cfg: ConfigSnapshot,
	change: FileChange,
): AppliedChange {
	const file = FILE_OF[change.target];
	let value: unknown;
	let action: string;
	let id: string | undefined;
	if (change.op === "upsert" || change.op === "remove") {
		const label = LIST_LABEL[change.target];
		const items = listOf(cfg, change.target);
		if (change.op === "upsert") {
			const item = change.item as { id: string };
			id = item.id;
			const at = items.findIndex((x) => x.id === id);
			const next = [...items];
			if (at >= 0) next[at] = item;
			else next.push(item);
			action = `${at >= 0 ? "修改" : "新增"}${label} ${id}`;
			const cron =
				"cron" in item
					? (item as { cron: string }).cron
					: "schedule_cron" in item
						? (item as { schedule_cron: string }).schedule_cron
						: undefined;
			if (cron !== undefined) {
				try {
					checkCron(cron);
				} catch (e) {
					if (e instanceof CronError) throw new ToolArgError(e.message);
					throw e;
				}
			}
			value = withList(cfg, change.target, next);
		} else {
			id = change.id;
			if (!items.some((x) => x.id === change.id))
				throw new ToolArgError(`没有 id 为 ${change.id} 的${label}`);
			value = withList(
				cfg,
				change.target,
				items.filter((x) => x.id !== change.id),
			);
			action = `删除${label} ${change.id}`;
		}
	} else {
		value = mergeSet(cfg[file] as Plain, change.values as Plain);
		action = `修改${SET_LABEL[file]}`;
	}
	const parsed = CONFIG_FILE_SCHEMAS[file].safeParse(value);
	if (!parsed.success)
		throw new ToolArgError(
			`改动后的 ${file}.yaml 校验不过：${zodText(parsed.error)}`,
		);
	return { file, value: parsed.data, action, ...(id !== undefined && { id }) };
}

const SET_LABEL: Record<ConfigFileName, string> = {
	schedules: "定时任务",
	rules: "规则提醒",
	push: "推送设置",
	limits: "花费和次数上限",
	sources: "数据源设置",
};

const LIMIT_LABEL: Record<Exclude<keyof LimitsFile, "version">, string> = {
	per_run_usd: "单次运行花费上限（美元）",
	monthly_usd: "每月花费上限（美元）",
	wall_clock_min: "单次运行时长上限（分钟）",
	codex_tokens_per_run: "Codex 单次 token 上限",
	daily_wakeups: "每天事件唤醒次数上限",
	daily_pushes: "每天推送条数上限",
	auth: "计费方式",
	env_secrets: "从环境变量读密钥",
	harness: "无人值守运行用的 harness",
	model: "无人值守运行用的模型",
};

/**
 * What a limits change does to the harness and model of unattended runs,
 * as preview warnings (they are not loosenings, but change whose quota and
 * which model the runs use).
 */
export function runnerNotes(
	before: ConfigSnapshot,
	after: ConfigSnapshot,
): string[] {
	const b = before.limits;
	const a = after.limits;
	if (a.harness === b.harness && a.model === b.model) return [];
	const model = (l: LimitsFile) => l.model ?? "默认模型";
	const out = [
		`${LIMIT_LABEL.harness}和模型：${b.harness}（${model(b)}）→ ${a.harness}（${model(a)}），之后没有指定的简报和事件评估都这样跑${a.harness === "codex" ? "，用的是 Codex（OpenAI）那边的额度" : ""}`,
	];
	if (a.model !== undefined && a.harness !== b.harness)
		out.push(`模型 ${a.model} 要是 ${a.harness} 支持的模型，否则运行会失败`);
	return out;
}

/** Where the change loosens a limit (plan 6 B2); each is shown as "⚠ 放宽". */
export function loosening(
	before: ConfigSnapshot,
	after: ConfigSnapshot,
): string[] {
	const out: string[] = [];
	const b: LimitsFile = before.limits;
	const a: LimitsFile = after.limits;
	for (const k of [
		"per_run_usd",
		"monthly_usd",
		"wall_clock_min",
		"codex_tokens_per_run",
		"daily_wakeups",
		"daily_pushes",
	] as const) {
		if (a[k] > b[k]) out.push(`提高${LIMIT_LABEL[k]}：${b[k]} → ${a[k]}`);
	}
	if (a.env_secrets && !b.env_secrets)
		out.push("允许连接器从环境变量读密钥（不只从 Vault）");
	if (a.auth === "api_key" && b.auth !== "api_key")
		out.push("无人值守运行改用 API key 计费（按用量付费，不走订阅）");
	if (after.push.event_alerts.enabled && !before.push.event_alerts.enabled)
		out.push("打开事件唤醒：命中事件时会在后台启动 agent");
	return out;
}

/** True when the change starts unattended runs that use the user's quota. */
export function usesQuota(
	before: ConfigSnapshot,
	after: ConfigSnapshot,
	change: FileChange,
): boolean {
	if (change.target === "schedules" && change.op === "upsert")
		return (change.item as { enabled?: boolean }).enabled !== false;
	return after.push.event_alerts.enabled && !before.push.event_alerts.enabled;
}
