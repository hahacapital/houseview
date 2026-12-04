import { RPC_ERR, zRpcParams } from "@houseview/protocol";
import { resolveRef } from "../../tools/refs.js";
import { defineMethod, RpcError } from "./method.js";

export const refResolve = defineMethod({
	name: "ref.resolve",
	params: zRpcParams["ref.resolve"],
	mainOnly: true,
	handler: (svc, p) => {
		try {
			return { result: { value: resolveRef(svc.ctx, p.ref) } };
		} catch (e) {
			if (e instanceof Error) throw new RpcError(RPC_ERR.params, e.message);
			throw e;
		}
	},
});
