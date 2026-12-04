import { zRpcParams } from "@houseview/protocol";
import { defineMethod } from "./method.js";

export const daemonStatus = defineMethod({
	name: "daemon.status",
	params: zRpcParams["daemon.status"],
	mainOnly: true,
	handler: ({ runtime: r, vault }) => ({
		result: {
			pid: r.pid,
			version: r.version,
			startedAt: r.startedAt,
			home: r.home,
			recovered: r.recovered,
			...(r.selfcheck ? { selfcheck: r.selfcheck } : {}),
			...(vault ? { vault: vault.status() } : {}),
		},
	}),
});
