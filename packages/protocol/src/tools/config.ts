import { z } from "zod";
import type { ToolSpec } from "./index.js";

/** Conversational configuration (plan 6 part B). Main agent only. */
export const CONFIG_TOOLS: readonly ToolSpec[] = [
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
