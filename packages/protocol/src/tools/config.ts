import { z } from "zod";
import {
	CONFIG_FILE_NAMES,
	type ConfigFileName,
	zConfigChange,
} from "../config.js";
import type { ToolSpec } from "./index.js";

/** Conversational configuration (plan 6 part B). Main agent only. */
export const CONFIG_TOOLS: readonly ToolSpec[] = [
	{
		name: "config_propose",
		scope: "config",
		mainOnly: true,
		description:
			"提议一条配置改动（定时任务、规则提醒、推送、花费上限、数据源）。不会生效：返回 proposal_id 和预览（前后对比、下次运行时间、每月花费估算、是否用后台额度、标红的放宽项、试连结果）。把预览的 summary 原样转述给用户，用户明确确认后再调 config_apply。默认值由你给出，用户只改不满意的地方。",
		input: z.object({ change: zConfigChange }),
	},
	{
		name: "config_apply",
		scope: "config",
		mainOnly: true,
		confirm: true,
		description:
			"让一条配置提议生效。只在用户看过预览并明确确认后调用，不要替用户确认。提议 30 分钟内有效；配置在提议之后被改过会被拒绝，需要重新提议。返回 awaiting_confirmation 时告诉用户去 Telegram 点确认。",
		input: z.object({ proposal_id: z.string().min(1).max(80) }),
	},
	{
		name: "config_undo",
		scope: "config",
		mainOnly: true,
		confirm: true,
		description:
			"撤销一条配置改动：不给 change_id 时撤销最近一条还没撤销的改动。先用 config_history 告诉用户撤的是哪一条。之后还有改动时会被拒绝，要先撤销更新的那条。",
		input: z.object({ change_id: z.string().min(1).max(80).optional() }),
	},
	{
		name: "config_history",
		scope: "config",
		mainOnly: true,
		description:
			"配置改动记录，最新的在前：来源（对话提议、撤销、手改、Telegram 确认）、时间和改动的前 20 行。",
		input: z.object({
			limit: z.int().min(1).max(100).default(20),
			file: z.string().min(1).max(40).optional(),
		}),
	},
	{
		name: "config_show",
		scope: "config",
		mainOnly: true,
		description:
			"当前配置的中文摘要和原始值：定时任务（含下次运行时间）、规则提醒、推送（Telegram 只显示是否绑定）、花费上限、数据源；附每月花费估算、手改后校验不过的文件和等待确认的提议。用户问“我现在配了什么”时用。",
		input: z.object({
			targets: z
				.array(
					z.enum(CONFIG_FILE_NAMES as [ConfigFileName, ...ConfigFileName[]]),
				)
				.min(1)
				.max(5)
				.optional(),
		}),
	},
];
