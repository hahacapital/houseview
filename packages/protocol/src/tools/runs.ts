import { z } from "zod";
import { MONTH_RE } from "../refs.js";
import type { ToolSpec } from "./index.js";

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
];
