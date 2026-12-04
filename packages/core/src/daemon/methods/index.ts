import { jobsRun } from "./jobs.js";
import type { RpcMethod } from "./method.js";
import { refResolve } from "./ref.js";
import { selfcheckLive, selfcheckRun } from "./selfcheck.js";
import { daemonStatus } from "./status.js";
import { daemonStop } from "./stop.js";
import { tokenIssue } from "./token.js";
import { toolsCall, toolsList } from "./tools.js";
import { VAULT_METHODS } from "./vault.js";

/**
 * Every RPC method the daemon serves. A new method is a new file in this
 * directory plus one line here (and its params in protocol/src/rpc.ts if
 * clients outside core call it).
 */
export const METHODS: readonly RpcMethod[] = [
	daemonStatus,
	daemonStop,
	toolsList,
	toolsCall,
	refResolve,
	tokenIssue,
	...VAULT_METHODS,
	jobsRun,
	selfcheckRun,
	selfcheckLive,
];
