import { z } from "zod";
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
];
