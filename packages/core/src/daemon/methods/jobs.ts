import { RPC_ERR, zRpcParams } from "@houseview/protocol";
import { JOBS_RUN_TIMEOUT_MS } from "../../scheduler/scheduler.js";
import { defineMethod, RpcError } from "./method.js";

/**
 * `jobs.run {kind, args}` (plan 6 E1, main agent and CLI only): enqueue a job
 * and wait for it, at most 10 minutes. The CLI's write commands call this
 * while the daemon runs, so the daemon stays the only writer (〔我定〕17).
 */
export const jobsRun = defineMethod({
	name: "jobs.run",
	params: zRpcParams["jobs.run"],
	mainOnly: true,
	handler: async (svc, p) => {
		if (svc.scheduler === undefined)
			throw new RpcError(RPC_ERR.toolFailed, "调度器未启用");
		let r: Awaited<ReturnType<typeof svc.scheduler.runNow>>;
		try {
			r = await svc.scheduler.runNow(p.kind, p.args ?? {}, {
				timeoutMs: JOBS_RUN_TIMEOUT_MS,
			});
		} catch (e) {
			throw new RpcError(
				RPC_ERR.params,
				e instanceof Error ? e.message : String(e),
			);
		}
		// Plain JSON (Decimals become strings, as the CLI prints them).
		return { result: JSON.parse(JSON.stringify(r)) };
	},
});
