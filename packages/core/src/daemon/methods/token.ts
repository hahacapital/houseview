import { RPC_ERR, zRpcParams } from "@houseview/protocol";
import { InvalidParentToken, ScopeError } from "../../state/store.js";
import { defineMethod, RpcError } from "./method.js";

export const tokenIssue = defineMethod({
	name: "token.issue",
	params: zRpcParams["token.issue"],
	mainOnly: true,
	handler: ({ state }, p) => {
		try {
			const token = state.issueToken({
				scopes: p.scopes,
				ttlSec: p.ttl_sec,
				parentToken: p.parent_token,
			});
			return { result: { token } };
		} catch (e) {
			if (e instanceof InvalidParentToken)
				throw new RpcError(
					RPC_ERR.unauthorized,
					"parent_token 无效、过期或已作废",
				);
			if (e instanceof ScopeError || e instanceof RangeError)
				throw new RpcError(RPC_ERR.params, e.message);
			throw e;
		}
	},
});
