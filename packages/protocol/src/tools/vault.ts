import { z } from "zod";
import { zConnectorId, zVaultKind, zVaultName } from "../vault.js";
import type { ToolSpec } from "./index.js";

/** Vault entries: names and metadata only, never plaintext (plan 6 part C). Main agent only. */
export const VAULT_TOOLS: readonly ToolSpec[] = [
	{
		name: "vault_list",
		scope: "vault",
		mainOnly: true,
		description:
			"列出 Vault 里的条目：名称、类型、网址、有没有用户名、授权给了哪些连接器、添加/更新/上次使用/过期时间。不含密码、key、用户名和备注本身，也没有任何工具能读到明文。Vault 锁着时 locked 为 true、entries 为空，告诉用户在终端执行 houseview unlock。",
		input: z.object({}),
	},
	{
		name: "vault_input_link",
		scope: "vault",
		mainOnly: true,
		description:
			"生成一个本机输入页链接（127.0.0.1，5 分钟内有效、提交一次就失效），让用户自己在页面上输入或替换密码、API key、token、备注；密钥不要在对话里要，也不要让用户贴进对话。给了 for_connector 时页面上有一个默认不勾的“允许该连接器使用”复选框。把 url 发给用户；主机是远程的（如 EC2）时同时给出 ssh_hint 里的端口转发命令。replacing 为 true 表示会替换已有条目（元数据保留）。给已有条目加连接器授权用 config_propose 的 vault_grant。",
		input: z.object({
			name: zVaultName,
			kind: zVaultKind,
			for_connector: zConnectorId.optional(),
			url: z.string().max(2000).optional(),
		}),
	},
	{
		name: "vault_view_link",
		scope: "vault",
		mainOnly: true,
		description:
			"用户想看自己存的密码或 key 时用：生成一个本机查看页链接，用户在页面上再输入一次 Vault 口令才显示明文（30 秒后自动隐藏）。你拿不到明文，只把 url（远程主机再加 ssh_hint）发给用户。",
		input: z.object({ name: zVaultName }),
	},
	{
		name: "vault_delete",
		scope: "vault",
		mainOnly: true,
		confirm: true,
		description:
			"删除一个 Vault 条目（不能撤销，明文就没了）。只在用户明确要删时调用。删完把 reminder 转告用户：到来源方那里也作废这个 key 或改密码。返回 awaiting_confirmation 时告诉用户去 Telegram 点确认。",
		input: z.object({ name: zVaultName }),
	},
];
