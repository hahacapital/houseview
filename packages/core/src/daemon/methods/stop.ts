import { zRpcParams } from "@houseview/protocol";
import { defineMethod } from "./method.js";

export const daemonStop = defineMethod({
	name: "daemon.stop",
	params: zRpcParams["daemon.stop"],
	mainOnly: true,
	handler: ({ runtime }) => ({
		result: { stopping: true, pid: runtime.pid },
		after: () => void runtime.close().catch(() => undefined),
	}),
});
