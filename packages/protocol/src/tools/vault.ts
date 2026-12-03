import { z } from "zod";
import type { ToolSpec } from "./index.js";

/** Vault entries: names and metadata only, never plaintext (plan 6 part C). Main agent only. */
export const VAULT_TOOLS: readonly ToolSpec[] = [
	{
		name: "vault_delete",
		scope: "vault",
		mainOnly: true,
		confirm: true,
		placeholder: true,
		description: "（占位，计划 6 C 部分实现）删除一个 Vault 条目。",
		input: z.object({}),
	},
];
