import type { VaultKind } from "@houseview/protocol";
import type { ConfigService } from "../config/service.js";
import { deleteEntry, publicEntry, unlockedStore } from "../vault/grants.js";
import type { VaultService } from "../vault/service.js";
import { VaultLocked } from "../vault/store.js";
import type { WebServer } from "../web/server.js";
import {
	type HandlerTable,
	ToolArgError,
	type ToolContext,
	ToolFailed,
} from "./context.js";

function need<T>(v: T | undefined, what: string): T {
	if (v === undefined)
		throw new ToolFailed(
			`${what}没有启用：Vault 工具只在 Houseview daemon 里可用`,
		);
	return v;
}
const vaultOf = (ctx: ToolContext): VaultService =>
	need(ctx.services?.vault, "Vault 服务");
const webOf = (ctx: ToolContext): WebServer =>
	need(ctx.services?.web, "本机页面服务");
const configOf = (ctx: ToolContext): ConfigService =>
	need(ctx.services?.config, "配置服务");

/** Handlers for protocol/src/tools/vault.ts (plan 6 C5). */
export const VAULT_HANDLERS: HandlerTable = {
	vault_list: (ctx) => {
		const vault = vaultOf(ctx);
		const st = vault.status();
		if (vault.locked)
			return {
				initialized: st.initialized,
				locked: true,
				entries: [],
				hint: st.initialized
					? new VaultLocked().message
					: "还没有 Vault，请在终端执行 `houseview vault init`",
			};
		return {
			initialized: true,
			locked: false,
			entries: vault.store().list().map(publicEntry),
		};
	},

	vault_input_link: async (
		ctx,
		a: { name: string; kind: VaultKind; for_connector?: string; url?: string },
	) => {
		const s = unlockedStore(vaultOf(ctx));
		const web = webOf(ctx);
		const replacing = s.has(a.name);
		if (replacing) {
			const kind = s.meta(a.name).kind;
			if (kind !== a.kind)
				throw new ToolArgError(
					`条目 ${a.name} 已经存在，类型是 ${kind}；替换时 kind 要一致，或换个名称`,
				);
		}
		const link = await web.createLink("input", {
			name: a.name,
			kind: a.kind,
			...(a.for_connector !== undefined && { for_connector: a.for_connector }),
			...(a.url !== undefined && { url: a.url }),
		});
		return { ...link, replacing };
	},

	vault_view_link: (ctx, a: { name: string }) => {
		const s = unlockedStore(vaultOf(ctx));
		if (!s.has(a.name)) throw new ToolArgError(`Vault 里没有条目 ${a.name}`);
		return webOf(ctx).createLink("view", { name: a.name });
	},

	vault_delete: (ctx, a: { name: string }, caller) =>
		deleteEntry(configOf(ctx), vaultOf(ctx), a.name, caller),
};
