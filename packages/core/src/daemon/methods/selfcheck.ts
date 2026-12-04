import { RPC_ERR, zRpcParams } from "@houseview/protocol";
import { runSelfCheck } from "../../selfcheck.js";
import { runLiveSelfCheck } from "../../selfcheck-live.js";
import { defineMethod, RpcError } from "./method.js";

/**
 * `selfcheck.run` (plan 6 J1, main agent and CLI only): the startup
 * self-check again, now. Does not start a scheduler the startup check kept
 * off: that takes a restart.
 */
export const selfcheckRun = defineMethod({
	name: "selfcheck.run",
	params: zRpcParams["selfcheck.run"],
	mainOnly: true,
	handler: async (svc) => ({
		result: { ...(await runSelfCheck(svc)), startup: svc.runtime.selfcheck },
	}),
});

/** `selfcheck.live {harness}`: one real harness run (spends quota; by hand only). */
export const selfcheckLive = defineMethod({
	name: "selfcheck.live",
	params: zRpcParams["selfcheck.live"],
	mainOnly: true,
	handler: async (svc, p) => {
		if (svc.runner === undefined)
			throw new RpcError(RPC_ERR.toolFailed, "运行器未启用");
		return {
			result: await runLiveSelfCheck(svc, {
				harness: p.harness,
				...(p.model ? { model: p.model } : {}),
			}),
		};
	},
});
