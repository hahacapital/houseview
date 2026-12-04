import { z } from "zod";
import { zUtc } from "../decimal.js";
import { MONTH_RE } from "../refs.js";
import { WORKFLOW_INPUT_EXPIRY_HOURS, WORKFLOW_WAIT_MAX_SEC } from "../runs.js";
import type { ToolSpec } from "./index.js";

const zWorkflowSymbol = z
	.string()
	.min(1)
	.max(32)
	.regex(/^[A-Za-z0-9.^:=_-]+$/);

/** Unattended runs, spend, workflows and push tests (plan 6 parts D, F, G). Main agent only. */
export const RUNS_TOOLS: readonly ToolSpec[] = [
	{
		name: "push_test",
		scope: "runs",
		mainOnly: true,
		description:
			"给已绑定的 Telegram 发一条测试消息，返回 {ok, detail}。用户问“推送通不通”或刚绑定完时用；没绑定时 detail 说明怎么绑定（Vault 存 bot token，给 bot 发 /start，回对话确认）。",
		input: z.object({}),
	},
	{
		name: "spend_summary",
		scope: "runs",
		mainOnly: true,
		description:
			"无人值守运行（定时简报、事件评估、固定流程）某个月的花费：合计、按任务类型和 harness 分开、运行次数、每月上限和剩余，都是估算。月份按定时任务的时区算，不给 month 时是本月。用户问“这个月花了多少”“还剩多少额度”时用。",
		input: z.object({
			month: z.string().regex(MONTH_RE, "月份写成 YYYY-MM").optional(),
		}),
	},
	{
		name: "runs_list",
		scope: "runs",
		mainOnly: true,
		description:
			"最近的无人值守运行，最新的在前：任务 id、类型、触发方式、状态、开始时间、花费（估算）和出处核对结果。用户问“昨天的简报跑了没有”“最近哪次失败了”时用；kind 可选 brief、event_wake、workflow。",
		input: z.object({
			limit: z.int().min(1).max(50).default(20),
			kind: z.string().min(1).max(40).optional(),
		}),
	},
	{
		name: "workflow_start",
		scope: "runs",
		mainOnly: true,
		description:
			"启动固定流程。目前只有 event_impact：某个事件（财报、公告、大跌）对组合的影响，由四个无人值守步骤完成（宏观背景、标的表现、事件新闻并行，最后算对组合的影响），会花订阅额度。args：symbols 相关标的，event 一句话写事件，as_of 时间点（YYYY-MM-DDTHH:MM:SSZ，可省略）。返回 {run_id, estimated_usd（估算）}；预估超过本次预算或本月剩余额度时返回错误、不启动，这时先问用户。启动后用 workflow_wait 等结果。",
		input: z.object({
			name: z.literal("event_impact"),
			args: z
				.strictObject({
					symbols: z.array(zWorkflowSymbol).min(1).max(20).optional(),
					event: z.string().min(1).max(500).optional(),
					as_of: zUtc.optional(),
				})
				.default({}),
		}),
	},
	{
		name: "workflow_wait",
		scope: "runs",
		mainOnly: true,
		description: `等固定流程的进展，最多 timeout_sec 秒（默认 120，最多 ${WORKFLOW_WAIT_MAX_SEC}）。返回 status：running 还在跑（再调一次）；needs_input 某一步缺信息，questions 里是要问用户的问题（带 step 和 id），问清楚后用 workflow_answer 回答，不要替用户编，${WORKFLOW_INPUT_EXPIRY_HOURS} 小时内没有回答流程会过期停止（failed），并推送告诉用户；succeeded 完成，result 是各步的 data 和 claims（数字和出处）；failed 失败，error 说明原因，不会自动重跑。`,
		input: z.object({
			run_id: z.string().min(1).max(100),
			timeout_sec: z.int().min(1).max(WORKFLOW_WAIT_MAX_SEC).default(120),
		}),
	},
	{
		name: "workflow_answer",
		scope: "runs",
		mainOnly: true,
		description: `回答固定流程某一步的问题（workflow_wait 返回 needs_input 时）。step 是步骤 id，answers 的 id 对应问题的 id，text 写用户的回答。这一步会续接原来的会话继续做；每步最多追问 2 轮，第 3 次还缺信息就判失败。提问后 ${WORKFLOW_INPUT_EXPIRY_HOURS} 小时内没有回答，流程过期停止，再回答会返回错误，只能用 workflow_start 重新启动。回答后用 workflow_wait 继续等。`,
		input: z.object({
			run_id: z.string().min(1).max(100),
			step: z.string().min(1).max(40),
			answers: z
				.array(
					z.object({
						id: z.string().min(1).max(40),
						text: z.string().min(1).max(2000),
					}),
				)
				.min(1)
				.max(5),
		}),
	},
];
