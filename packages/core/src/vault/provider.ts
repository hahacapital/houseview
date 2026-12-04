import { existsSync } from "node:fs";
import { MissingSecret, type SecretProvider } from "../secrets.js";
import { isoUtc } from "../time.js";
import { wipe } from "./crypto.js";
import type { VaultService } from "./service.js";
import { appendUsage } from "./usage.js";

/**
 * The entry exists but is not granted to this caller. A MissingSecret, so code
 * that skips a connector without its key treats it the same way.
 */
export class VaultNotAuthorized extends MissingSecret {
	constructor(
		name: string,
		readonly caller: string,
	) {
		super(name);
		this.message = `Vault 条目 ${name} 没有授权给 ${caller}`;
		this.name = "VaultNotAuthorized";
	}
}

/**
 * Secrets for connectors, by entry name (built-ins: `fred`, `sec_user_agent`,
 * `telegram_bot`) and caller = connector id. The vault comes first: an entry
 * there goes only to the connectors it is granted to. A name the vault does
 * not hold falls back to the environment (decision 6) unless that is turned
 * off. Locked: VaultLocked, so the calling job can wait on whenUnlocked().
 */
export class VaultSecretProvider implements SecretProvider {
	constructor(
		private readonly vault: VaultService,
		private env: SecretProvider | null,
		private readonly home: string,
	) {}

	/** null when limits.env_secrets is false. */
	setEnv(env: SecretProvider | null): void {
		this.env = env;
	}

	get(name: string, caller: string): string {
		const at = isoUtc(this.vault.now());
		if (existsSync(this.vault.path)) {
			const store = this.vault.store(); // throws VaultLocked
			if (store.has(name)) {
				if (!store.meta(name).connectors.includes(caller))
					throw new VaultNotAuthorized(name, caller);
				const b = store.reveal(name);
				const s = b.toString("utf8");
				wipe(b);
				appendUsage(this.home, { at, name, caller, action: "get" });
				this.vault.noteUsed(name, at);
				return s;
			}
		}
		if (this.env === null) throw new MissingSecret(name);
		const v = this.env.get(name, caller);
		appendUsage(this.home, {
			at,
			name,
			caller: `${caller}(env)`.slice(0, 100),
			action: "get",
		});
		return v;
	}
}
