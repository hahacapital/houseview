import { RPC_ERR, zVaultRpcParams } from "@houseview/protocol";
import type { VaultService } from "../../vault/service.js";
import {
	VaultBadPassphrase,
	VaultExists,
	VaultNotInitialized,
} from "../../vault/store.js";
import type { DaemonServices } from "../services.js";
import { defineMethod, RpcError } from "./method.js";

function vaultOf(svc: DaemonServices): VaultService {
	if (!svc.vault) throw new RpcError(RPC_ERR.toolFailed, "Vault 模块没有启用");
	return svc.vault;
}

/** Known vault errors become -32602 with our own message; nothing echoes params. */
async function guarded<T>(f: () => Promise<T>): Promise<T> {
	try {
		return await f();
	} catch (e) {
		if (
			e instanceof VaultBadPassphrase ||
			e instanceof VaultExists ||
			e instanceof VaultNotInitialized
		)
			throw new RpcError(RPC_ERR.params, e.message);
		throw e;
	}
}

export const vaultInit = defineMethod({
	name: "vault.init",
	params: zVaultRpcParams["vault.init"],
	mainOnly: true,
	handler: async (svc, p) => {
		const v = vaultOf(svc);
		await guarded(() => v.init(Buffer.from(p.passphrase, "utf8"), p.remember));
		return { result: v.status() };
	},
});

export const vaultUnlock = defineMethod({
	name: "vault.unlock",
	params: zVaultRpcParams["vault.unlock"],
	mainOnly: true,
	handler: async (svc, p) => {
		const v = vaultOf(svc);
		await guarded(() =>
			v.unlock(Buffer.from(p.passphrase, "utf8"), p.remember),
		);
		return { result: v.status() };
	},
});

export const vaultLock = defineMethod({
	name: "vault.lock",
	params: zVaultRpcParams["vault.lock"],
	mainOnly: true,
	handler: async (svc, p) => {
		const v = vaultOf(svc);
		await v.lock(p.forget ?? false);
		return { result: v.status() };
	},
});

export const vaultStatus = defineMethod({
	name: "vault.status",
	params: zVaultRpcParams["vault.status"],
	mainOnly: true,
	handler: (svc) => ({ result: vaultOf(svc).status() }),
});

export const VAULT_METHODS = [vaultInit, vaultUnlock, vaultLock, vaultStatus];
