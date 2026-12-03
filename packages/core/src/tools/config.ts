import { type HandlerTable, ToolFailed } from "./context.js";

const notYet = (): never => {
	throw new ToolFailed("还没实现");
};

/** Handlers for protocol/src/tools/config.ts; placeholders until plan 6 part B. */
export const CONFIG_HANDLERS: HandlerTable = {
	config_show: () => ({}),
	config_apply: notYet,
	config_undo: notYet,
};
