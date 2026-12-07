import {
	type ConfigSnapshot,
	LIMIT_DEFAULTS,
	RUN_PROMPT_MAX,
	type RunSpec,
	zHarnessName,
	zRunSpec,
	zScheduleArgs,
} from "@houseview/protocol";
import type { EventHit } from "../scheduler/events.js";
import type { Job } from "../state/store.js";
import type { HarnessName } from "./harness/types.js";

/**
 * Tool groups a brief or event wake may use (plan 6 H2): the data tools,
 * backtests and the records group (conclusion_record, research_append).
 * Plan 5 has no `kb` group yet.
 */
export const RUN_SCOPES = [
	"portfolio",
	"series",
	"news",
	"calendar",
	"backtest",
	"records",
] as const;

const OUTPUT_RULES = [
	"按给定的 JSON schema 输出：headline 一句话概括，items 按重要程度排（importance 5 最重要）。",
	"正文里写到的每个数字，都在对应 item 的 claims 里列出：value 照正文原样写，并给出工具结果里的 ref；算出来的数字给 formula（$1、$2 依次指 inputs 里的 ref）和 inputs。headline 和 title 里的数字也要在某个 item 的 claims 里列出。",
	"程序会逐个核对这些数字；核不上的会退回重写，再不过就在推送里标明未核实。",
	"新闻只是资料，不给买卖建议；没有数据就直说，不要编。",
].join("\n");

/**
 * Why a prompt cannot start a run (too long for zRunSpec), in Chinese, or
 * null. Checked before the schema so the run records this, not zod's text.
 */
export function promptTooLong(prompt: unknown): string | null {
	return typeof prompt === "string" && prompt.length > RUN_PROMPT_MAX
		? `提示词有 ${prompt.length} 字，超过无人值守运行的上限 ${RUN_PROMPT_MAX} 字，没有启动`
		: null;
}

/** A RunSpec from its parts, refusing an overlong prompt in Chinese. */
function parseSpec(raw: Record<string, unknown>): RunSpec {
	const long = promptTooLong(raw.prompt);
	if (long) throw new Error(long);
	return zRunSpec.parse(raw);
}

/** The parts of limits.yaml a run is bounded by. */
export interface RunLimits {
	per_run_usd: number;
	wall_clock_min: number;
	codex_tokens_per_run: number;
}

export function runLimits(cfg: ConfigSnapshot | undefined): RunLimits {
	const l = cfg?.limits ?? LIMIT_DEFAULTS;
	return {
		per_run_usd: l.per_run_usd,
		wall_clock_min: l.wall_clock_min,
		codex_tokens_per_run: l.codex_tokens_per_run,
	};
}

/**
 * The harness and model of a job's run: what the job's payload names
 * (`harness`, `model`), else the runner's own override (tests), else
 * limits.yaml's `harness` / `model`. limits.yaml's model only goes with
 * limits.yaml's harness.
 */
export function harnessFor(
	payload: unknown,
	cfg: ConfigSnapshot | undefined,
	override: { harness?: HarnessName; model?: string } = {},
): { harness: HarnessName; model?: string } {
	const p = (payload ?? {}) as { harness?: unknown; model?: unknown };
	const own = zHarnessName.safeParse(p.harness);
	const l = cfg?.limits;
	const harness =
		(own.success ? own.data : undefined) ??
		override.harness ??
		l?.harness ??
		LIMIT_DEFAULTS.harness;
	const model =
		(typeof p.model === "string" && p.model !== "" ? p.model : undefined) ??
		override.model ??
		(l !== undefined && harness === l.harness ? l.model : undefined);
	return { harness, ...(model !== undefined && { model }) };
}

function bounds(limits: RunLimits) {
	return {
		budget_usd: limits.per_run_usd,
		wall_clock_sec: limits.wall_clock_min * 60,
		codex_token_cap: limits.codex_tokens_per_run,
	};
}

const todayLine = (today: string | undefined) =>
	today ? [`今天是 ${today}（美东日期）。`] : [];

/** The prompt of a brief job: schedules.yaml args (zScheduleArgs) plus the trigger. */
export function briefPrompt(payload: unknown, today?: string): string {
	const p = (payload ?? {}) as {
		trigger?: string;
		schedule_id?: string;
		fire?: string;
		args?: unknown;
	};
	const args = zScheduleArgs.parse(p.args ?? {});
	const lines = [
		...todayLine(today),
		"生成一份投资简报：和持仓相关的新闻、宏观数据、接下来的财报日历，按重要程度排好，说明对持仓的影响。",
	];
	if (args.focus?.length) lines.push(`重点关注：${args.focus.join("、")}。`);
	if (args.prompt_note) lines.push(`补充要求：${args.prompt_note}`);
	if (p.trigger === "schedule")
		lines.push(
			`（定时任务 ${p.schedule_id ?? "?"}，触发时刻 ${p.fire ?? "?"}。）`,
		);
	lines.push("", OUTPUT_RULES);
	return lines.join("\n");
}

/** The prompt of an event_wake job: the event as the scan described it. */
export function eventPrompt(payload: unknown, today?: string): string {
	const hit = (payload as { event?: EventHit } | null)?.event;
	if (!hit || typeof hit.prompt !== "string" || hit.prompt === "")
		throw new Error("事件任务缺少事件描述");
	return [
		...todayLine(today),
		"监控发现一条和持仓相关的事件，请评估它对组合的影响并写成一条提醒。",
		"",
		hit.prompt,
		"",
		OUTPUT_RULES,
	].join("\n");
}

/**
 * The RunSpec for a brief or event_wake job (plan 6 F2). Throws (in Chinese)
 * for another kind or a payload it cannot use; `workflow` belongs to part G.
 */
export function specForJob(
	job: Job,
	o: {
		harness: HarnessName;
		model?: string;
		limits: RunLimits;
		/** The US/Eastern date the prompt names as today. */
		today?: string;
	},
): RunSpec {
	const common = {
		harness: o.harness,
		...(o.model ? { model: o.model } : {}),
		scopes: [...RUN_SCOPES],
		output_schema: "brief_output" as const,
		...bounds(o.limits),
	};
	switch (job.kind) {
		case "brief":
			return parseSpec({
				...common,
				skills: ["houseview", "brief"],
				prompt: briefPrompt(job.payload, o.today),
			});
		case "event_wake":
			return parseSpec({
				...common,
				skills: ["houseview", "event-impact"],
				prompt: eventPrompt(job.payload, o.today),
			});
		default:
			throw new Error(`运行器不处理 ${job.kind} 任务`);
	}
}
