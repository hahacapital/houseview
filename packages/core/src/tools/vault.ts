import { type HandlerTable, ToolFailed } from "./context.js";

/** Handlers for protocol/src/tools/vault.ts; placeholders until plan 6 part C. */
export const VAULT_HANDLERS: HandlerTable = {
	vault_delete: () => {
		throw new ToolFailed("还没实现");
	},
};
