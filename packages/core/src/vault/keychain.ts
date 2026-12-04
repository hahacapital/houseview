import { createHash } from "node:crypto";
import { resolve } from "node:path";

/**
 * Where the daemon may cache the derived vault key so it unlocks on its own
 * after a restart. Any method may throw; callers treat that as "no keychain".
 */
export interface Keychain {
	get(): Buffer | null;
	set(key: Buffer): void;
	clear(): void;
}

export const KEYCHAIN_SERVICE = "houseview";

/** One keychain item per data directory. */
export function keychainAccount(home: string): string {
	const h = createHash("sha256").update(resolve(home)).digest("hex");
	return `vault:${h.slice(0, 12)}`;
}

interface KeyringEntry {
	getSecret(): number[] | Uint8Array | null;
	setSecret(secret: Uint8Array): void;
	deleteCredential(): boolean;
}
interface KeyringModule {
	Entry: new (
		service: string,
		account: string,
		options?: { linux?: { store?: "secret-service" | "keyutils" } },
	) => KeyringEntry;
}

/**
 * The OS keychain via @napi-rs/keyring (macOS Keychain, Windows Credential
 * Manager, Linux Secret Service). Null when the package is missing or the
 * store is unreachable — e.g. a headless Linux server without Secret Service,
 * where the vault then stays locked until `houseview unlock`.
 *
 * On Linux the entry is pinned to Secret Service: the library would otherwise
 * fall back to the kernel keyring, which does not survive a reboot (so it
 * cannot unlock at boot) yet keeps the key readable by every process of the
 * user for the whole session.
 */
export async function systemKeychain(home: string): Promise<Keychain | null> {
	let mod: KeyringModule;
	try {
		mod = (await import("@napi-rs/keyring")) as unknown as KeyringModule;
	} catch {
		return null;
	}
	let entry: KeyringEntry;
	try {
		entry = new mod.Entry(KEYCHAIN_SERVICE, keychainAccount(home), {
			linux: { store: "secret-service" },
		});
		entry.getSecret(); // probe: throws when the store is locked or absent
	} catch {
		return null;
	}
	return {
		get: () => {
			const s = entry.getSecret();
			return s === null ? null : Buffer.from(s);
		},
		set: (key) => entry.setSecret(new Uint8Array(key)),
		clear: () => {
			entry.deleteCredential();
		},
	};
}
