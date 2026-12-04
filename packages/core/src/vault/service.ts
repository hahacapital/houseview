import { existsSync } from "node:fs";
import { join } from "node:path";
import type { VaultStatus } from "@houseview/protocol";
import { DateTime } from "luxon";
import type { DaemonModule } from "../daemon/services.js";
import { EnvSecretProvider, type SecretProvider } from "../secrets.js";
import type { Clock } from "../time.js";
import { type VaultKdf, wipe } from "./crypto.js";
import { type Keychain, systemKeychain } from "./keychain.js";
import { VaultSecretProvider } from "./provider.js";
import { Redactor } from "./redact.js";
import {
	VaultBadPassphrase,
	VaultLocked,
	VaultNotInitialized,
	VaultStore,
} from "./store.js";

export function vaultPath(home: string): string {
	return join(home, "vault", "vault.bin");
}

export interface VaultServiceOptions {
	home: string;
	clock?: Clock;
	/** Argon2id cost for `init` (default KDF_MODERATE). */
	kdf?: VaultKdf;
	/** Default: the OS keychain, or none when unavailable. */
	keychain?: Keychain | null | (() => Promise<Keychain | null>);
	/** Fallback for names the vault does not hold (default: environment variables). */
	env?: SecretProvider | null;
	/** Least time between last_used_at rewrites of the file (default 60 s). */
	usageFlushMs?: number;
}

/**
 * The daemon's vault: locked until `houseview unlock` (or a key cached in the
 * system keychain) opens it. Work that needs secrets waits on whenUnlocked().
 */
export class VaultService implements DaemonModule {
	readonly path: string;
	private current: VaultStore | null = null;
	private keychainP: Promise<Keychain | null> | undefined;
	private keychainKnown: Keychain | null | undefined;
	private waiters: (() => void)[] = [];
	private readonly listeners = new Set<() => void>();
	private unsubscribe: (() => void) | undefined;
	private pendingUse = new Map<string, string>();
	private lastFlush = 0;
	private flushTimer: NodeJS.Timeout | undefined;
	/** Replaces vault plaintext in anything written or sent out. */
	readonly redactor: Redactor;
	/** What connectors call: `secrets.get(name, connectorId)`. */
	readonly secrets: VaultSecretProvider;
	/** The environment fallback given at construction (limits.env_secrets turns it off and on). */
	readonly env: SecretProvider | null;

	constructor(private readonly o: VaultServiceOptions) {
		this.path = vaultPath(o.home);
		this.redactor = new Redactor(this);
		this.env = o.env === undefined ? new EnvSecretProvider() : o.env;
		this.secrets = new VaultSecretProvider(this, this.env, o.home);
	}

	now(): DateTime {
		return this.o.clock ? this.o.clock() : DateTime.utc();
	}

	/** Records a use; last_used_at reaches the file at most once per usageFlushMs. */
	noteUsed(name: string, at: string): void {
		this.pendingUse.set(name, at);
		if (this.flushTimer) return;
		const wait = Math.max(
			0,
			this.lastFlush + (this.o.usageFlushMs ?? 60_000) - Date.now(),
		);
		this.flushTimer = setTimeout(() => this.flushUsage(), wait);
		this.flushTimer.unref();
	}

	/** Writes pending last_used_at now (also done on lock). Best effort. */
	flushUsage(): void {
		if (this.flushTimer) clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		if (this.pendingUse.size === 0 || this.current === null) return;
		const used = this.pendingUse;
		this.pendingUse = new Map();
		this.lastFlush = Date.now();
		try {
			this.current.touch(used);
		} catch {
			/* a timestamp is not worth failing a connector over */
		}
	}

	get home(): string {
		return this.o.home;
	}

	private keychain(): Promise<Keychain | null> {
		this.keychainP ??= (async () => {
			const k = this.o.keychain;
			let kc: Keychain | null;
			try {
				kc =
					k === undefined
						? await systemKeychain(this.o.home)
						: typeof k === "function"
							? await k()
							: k;
			} catch {
				kc = null;
			}
			this.keychainKnown = kc;
			return kc;
		})();
		return this.keychainP;
	}

	private safely<T>(f: () => T): T | null {
		try {
			return f();
		} catch {
			return null;
		}
	}

	status(): VaultStatus {
		const s: VaultStatus = {
			initialized: existsSync(this.path),
			locked: this.current === null,
			keychain: (this.keychainKnown ?? null) !== null,
		};
		if (this.current) s.entries = this.current.list().length;
		return s;
	}

	get locked(): boolean {
		return this.current === null;
	}

	/** The unlocked store; throws VaultLocked (whose message says to run `houseview unlock`). */
	store(): VaultStore {
		if (this.current === null) throw new VaultLocked();
		return this.current;
	}

	/** Resolves once the vault is unlocked (immediately if it is). */
	whenUnlocked(): Promise<void> {
		if (this.current) return Promise.resolve();
		return new Promise((r) => this.waiters.push(r));
	}

	/** Called on unlock, lock and every change to the entries. */
	onChange(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private emit(): void {
		for (const l of this.listeners) {
			try {
				l();
			} catch {
				/* a listener must not break the vault */
			}
		}
	}

	private async adopt(store: VaultStore, remember: boolean): Promise<void> {
		if (remember) {
			const kc = await this.keychain();
			if (kc) {
				const key = store.exportKey();
				this.safely(() => kc.set(key));
				wipe(key);
			}
		}
		if (this.current) {
			// Already unlocked meanwhile (e.g. by the keychain at start).
			store.lock();
			return;
		}
		this.current = store;
		this.unsubscribe = store.onChange(() => this.emit());
		this.emit();
		for (const w of this.waiters.splice(0)) w();
	}

	/** Creates the vault file. The passphrase buffer is wiped. */
	async init(passphrase: Buffer, remember: boolean): Promise<void> {
		try {
			const store = await VaultStore.create(this.path, passphrase, {
				kdf: this.o.kdf,
				clock: this.o.clock,
			});
			this.current?.lock();
			this.current = null;
			await this.adopt(store, remember);
		} finally {
			wipe(passphrase);
		}
	}

	/**
	 * Throws VaultNotInitialized or VaultBadPassphrase. When already unlocked
	 * the passphrase is still checked, so a wrong one never reports success.
	 */
	async unlock(passphrase: Buffer, remember: boolean): Promise<void> {
		try {
			const store = await VaultStore.open(this.path, {
				clock: this.o.clock,
			}).unlock(passphrase);
			await this.adopt(store, remember);
		} finally {
			wipe(passphrase);
		}
	}

	/** Checks a passphrase against the file; the unlocked state does not change. */
	async verifyPassphrase(passphrase: Buffer): Promise<boolean> {
		if (!existsSync(this.path)) throw new VaultNotInitialized();
		return VaultStore.open(this.path, { clock: this.o.clock }).verify(
			passphrase,
		);
	}

	/** Wipes the key and secrets from memory; `forget` also drops the keychain copy. */
	async lock(forget = false): Promise<void> {
		if (forget) {
			const kc = await this.keychain();
			if (kc) this.safely(() => kc.clear());
		}
		this.flushUsage();
		const s = this.current;
		this.current = null;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		if (s) {
			s.lock();
			this.emit();
		}
	}

	/** Auto-unlock from the keychain; a key that no longer opens the file is dropped. */
	async start(): Promise<void> {
		const kc = await this.keychain();
		if (!kc || this.current || !existsSync(this.path)) return;
		const key = this.safely(() => kc.get());
		if (!key) return;
		try {
			const store = VaultStore.open(this.path, {
				clock: this.o.clock,
			}).unlockWithKey(key);
			await this.adopt(store, false);
		} catch (e) {
			if (e instanceof VaultBadPassphrase) this.safely(() => kc.clear());
		} finally {
			wipe(key);
		}
	}

	async close(): Promise<void> {
		await this.lock(false);
	}
}
