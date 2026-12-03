import { z } from "zod";
import { zConfigChange } from "../config.js";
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
		name: "config_show",
		scope: "config",
		mainOnly: true,
		placeholder: true,
		description: "（占位，计划 6 B 部分实现）显示当前配置。",
		input: z.object({}),
	},
	{
		name: "config_apply",
		scope: "config",
		mainOnly: true,
		confirm: true,
		placeholder: true,
		description: "（占位，计划 6 B 部分实现）应用一条配置提议。",
		input: z.object({}),
	},
	{
		name: "config_undo",
		scope: "config",
		mainOnly: true,
		confirm: true,
		placeholder: true,
		description: "（占位，计划 6 B 部分实现）撤销最近一次配置改动。",
		input: z.object({}),
	},
];
