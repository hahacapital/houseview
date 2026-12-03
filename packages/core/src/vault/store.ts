import { existsSync } from "node:fs";
import {
	type VaultEntryMeta,
	type VaultPutMeta,
	zConnectorId,
	zVaultEntryMeta,
	zVaultName,
	zVaultPutMeta,
} from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import { type Clock, isoUtc } from "../time.js";
import {
	deriveKey,
	KDF_MODERATE,
	KEY_BYTES,
	NONCE_BYTES,
	randomBytes,
	SALT_BYTES,
	type SecureBuffer,
	seal,
	secureAlloc,
	secureCopy,
	unseal,
	type VaultKdf,
	wipe,
} from "./crypto.js";
import {
	atomicWrite0600,
	encodeVaultFile,
	headerKdf,
	readVaultFile,
	VaultCorrupt,
	type VaultHeader,
	type VaultWriter,
} from "./file.js";

export { VaultCorrupt };

export class VaultBadPassphrase extends Error {
	constructor() {
		super("Vault 口令不对（或文件已被改动）");
		this.name = "VaultBadPassphrase";
	}
}

export class VaultLocked extends Error {
	constructor() {
		super("Vault 锁着，请在终端执行 `houseview unlock`");
		this.name = "VaultLocked";
	}
}

export class VaultExists extends Error {
	constructor(path: string) {
		super(`Vault 已经存在：${path}`);
		this.name = "VaultExists";
	}
}

export class VaultNotInitialized extends Error {
	constructor() {
		super("还没有 Vault，请在终端执行 `houseview vault init`");
		this.name = "VaultNotInitialized";
	}
}

export class VaultEntryNotFound extends Error {
	constructor(readonly entry: string) {
		super(`Vault 里没有条目 ${entry}`);
		this.name = "VaultEntryNotFound";
	}
}

export interface VaultStoreOptions {
	clock?: Clock;
	/** Test seam: how the file is written (default: atomic, 0600). */
	write?: VaultWriter;
}

interface Entry {
	meta: VaultEntryMeta;
	/** Guarded memory; wiped when the entry is replaced, deleted or locked. */
	secret: SecureBuffer;
}

/** The metadata document at the start of the decrypted payload. */
const zPayloadDoc = z.strictObject({
	v: z.literal(1),
	entries: z.array(
		zVaultEntryMeta.extend({
			off: z.number().int().min(0),
			len: z.number().int().min(1),
		}),
	),
});

/**
 * Payload layout: JSON metadata line (offsets into the secret area), "\n",
 * then the raw secret bytes. Secrets never become JS strings on the way in or
 * out; the whole payload lives in guarded memory and is wiped after use.
 */
function encodePayload(entries: Map<string, Entry>): SecureBuffer {
	let off = 0;
	const docs = [...entries.values()].map((e) => {
		const d = { ...e.meta, off, len: e.secret.length };
		off += e.secret.length;
		return d;
	});
	const json = Buffer.from(JSON.stringify({ v: 1, entries: docs }), "utf8");
	const out = secureAlloc(json.length + 1 + off);
	json.copy(out, 0);
	out[json.length] = 0x0a;
	let at = json.length + 1;
	for (const e of entries.values()) {
		e.secret.copy(out, at);
		at += e.secret.length;
	}
	return out;
}

function decodePayload(path: string, p: Buffer): Map<string, Entry> {
	const nl = p.indexOf(0x0a);
	if (nl < 0) throw new VaultCorrupt(path, "内容缺少分隔");
	let doc: z.infer<typeof zPayloadDoc>;
	try {
		doc = zPayloadDoc.parse(JSON.parse(p.subarray(0, nl).toString("utf8")));
	} catch {
		throw new VaultCorrupt(path, "条目元数据不对");
	}
	const area = p.subarray(nl + 1);
	const out = new Map<string, Entry>();
	for (const { off, len, ...meta } of doc.entries) {
		if (off + len > area.length || out.has(meta.name)) {
			for (const e of out.values()) wipe(e.secret);
			throw new VaultCorrupt(path, "条目位置不对");
		}
		out.set(meta.name, {
			meta,
			secret: secureCopy(area.subarray(off, off + len)),
		});
	}
	return out;
}

function sorted(entries: Map<string, Entry>): Map<string, Entry> {
	return new Map([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * The unlocked vault. Every change rewrites the whole file (fresh nonce,
 * atomic, 0600) before it takes effect in memory, so a failed write changes
 * nothing. The derived key and all secrets live in guarded memory until lock().
 */
export class VaultStore {
	private key: SecureBuffer | null;
	private entries: Map<string, Entry>;
	private readonly listeners = new Set<() => void>();
	private readonly clock: Clock;
	private readonly write: VaultWriter;

	private constructor(
		readonly path: string,
		private readonly header: Omit<VaultHeader, "nonce">,
		key: SecureBuffer,
		entries: Map<string, Entry>,
		o: VaultStoreOptions,
	) {
		this.key = key;
		this.entries = entries;
		this.clock = o.clock ?? (() => DateTime.utc());
		this.write = o.write ?? atomicWrite0600;
	}

	static async create(
		path: string,
		passphrase: Buffer,
		o: VaultStoreOptions & { kdf?: VaultKdf } = {},
	): Promise<VaultStore> {
		if (existsSync(path)) throw new VaultExists(path);
		const kdf = o.kdf ?? KDF_MODERATE;
		const salt = randomBytes(SALT_BYTES);
		const key = await deriveKey(passphrase, salt, kdf);
		const header = {
			v: 1 as const,
			kdf: {
				alg: "argon2id13" as const,
				salt: salt.toString("base64"),
				...kdf,
			},
		};
		const v = new VaultStore(path, header, key, new Map(), o);
		if (existsSync(path)) {
			v.lock();
			throw new VaultExists(path);
		}
		v.persist(v.entries);
		return v;
	}

	static open(path: string, o: VaultStoreOptions = {}): LockedVault {
		if (!existsSync(path)) throw new VaultNotInitialized();
		return new LockedVault(path, (h, key, entries) => {
			const { nonce: _n, ...rest } = h;
			return new VaultStore(path, rest, key, entries, o);
		});
	}

	get locked(): boolean {
		return this.key === null;
	}

	private need(): SecureBuffer {
		if (this.key === null) throw new VaultLocked();
		return this.key;
	}

	private entry(name: string): Entry {
		this.need();
		const e = this.entries.get(name);
		if (!e) throw new VaultEntryNotFound(name);
		return e;
	}

	/** Encrypts and writes `next`; on success it becomes the state, else nothing changes. */
	private persist(next: Map<string, Entry>): void {
		const key = this.need();
		const payload = encodePayload(next);
		try {
			const nonce = randomBytes(NONCE_BYTES);
			const file = encodeVaultFile(
				{ ...this.header, nonce: nonce.toString("base64") },
				(ad) => seal(key, nonce, payload, ad),
			);
			this.write(this.path, file);
		} finally {
			wipe(payload);
		}
		this.entries = next;
		for (const l of this.listeners) l();
	}

	/** Called after every change (put, delete, grant, revoke) and on lock. */
	onChange(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	list(): VaultEntryMeta[] {
		this.need();
		return [...this.entries.values()].map((e) => structuredClone(e.meta));
	}

	has(name: string): boolean {
		this.need();
		return this.entries.has(name);
	}

	meta(name: string): VaultEntryMeta {
		return structuredClone(this.entry(name).meta);
	}

	/** Adds or replaces an entry. Replacing keeps created_at and, unless given, the connectors. */
	put(name: string, meta: VaultPutMeta, secret: Buffer): VaultEntryMeta {
		this.need();
		zVaultName.parse(name);
		const m = zVaultPutMeta.parse(meta);
		if (secret.length === 0) throw new RangeError("密文不能为空");
		const now = isoUtc(this.clock());
		const old = this.entries.get(name);
		const full = zVaultEntryMeta.parse({
			...m,
			name,
			connectors: [...new Set(m.connectors ?? old?.meta.connectors ?? [])],
			created_at: old?.meta.created_at ?? now,
			updated_at: now,
			...(old?.meta.last_used_at
				? { last_used_at: old.meta.last_used_at }
				: {}),
		});
		const fresh = secureCopy(secret);
		const next = new Map(this.entries);
		next.set(name, { meta: full, secret: fresh });
		try {
			this.persist(sorted(next));
		} catch (e) {
			wipe(fresh);
			throw e;
		}
		if (old) wipe(old.secret);
		return structuredClone(full);
	}

	delete(name: string): VaultEntryMeta {
		const old = this.entry(name);
		const next = new Map(this.entries);
		next.delete(name);
		this.persist(next);
		wipe(old.secret);
		return structuredClone(old.meta);
	}

	private setConnectors(
		name: string,
		f: (cs: string[]) => string[],
	): VaultEntryMeta {
		const old = this.entry(name);
		const meta = zVaultEntryMeta.parse({
			...old.meta,
			connectors: f(old.meta.connectors),
			updated_at: isoUtc(this.clock()),
		});
		const next = new Map(this.entries);
		next.set(name, { meta, secret: old.secret });
		this.persist(next);
		return structuredClone(meta);
	}

	grant(name: string, connector: string): VaultEntryMeta {
		zConnectorId.parse(connector);
		return this.setConnectors(name, (cs) =>
			cs.includes(connector) ? cs : [...cs, connector].sort(),
		);
	}

	revoke(name: string, connector: string): VaultEntryMeta {
		return this.setConnectors(name, (cs) => cs.filter((c) => c !== connector));
	}

	/** Sets last_used_at for the named entries (unknown names are skipped), in one write. */
	touch(used: ReadonlyMap<string, string>): void {
		this.need();
		const next = new Map(this.entries);
		let changed = false;
		for (const [name, at] of used) {
			const e = next.get(name);
			if (!e) continue;
			next.set(name, {
				meta: { ...e.meta, last_used_at: at },
				secret: e.secret,
			});
			changed = true;
		}
		if (changed) this.persist(next);
	}

	/** The plaintext, copied into ordinary memory. Only the provider and the view page call this. */
	reveal(name: string): Buffer {
		return Buffer.from(this.entry(name).secret);
	}

	/** Each entry's secret (guarded memory, do not keep): for building the redaction table. */
	secrets(): { name: string; secret: Buffer }[] {
		this.need();
		return [...this.entries.values()].map((e) => ({
			name: e.meta.name,
			secret: e.secret,
		}));
	}

	/** A copy of the derived key, for the system keychain. */
	exportKey(): Buffer {
		return Buffer.from(this.need());
	}

	/** Wipes the key and every secret. Idempotent. */
	lock(): void {
		if (this.key === null) return;
		wipe(this.key);
		this.key = null;
		for (const e of this.entries.values()) wipe(e.secret);
		this.entries = new Map();
		for (const l of this.listeners) l();
		this.listeners.clear();
	}
}

/** A vault file that has not been decrypted yet. */
export class LockedVault {
	constructor(
		readonly path: string,
		private readonly make: (
			h: VaultHeader,
			key: SecureBuffer,
			entries: Map<string, Entry>,
		) => VaultStore,
	) {}

	private decrypt(key: SecureBuffer): VaultStore {
		const f = readVaultFile(this.path);
		const nonce = Buffer.from(f.header.nonce, "base64");
		const payload = unseal(key, nonce, f.ciphertext, f.ad);
		if (payload === null) {
			wipe(key);
			throw new VaultBadPassphrase();
		}
		try {
			return this.make(f.header, key, decodePayload(this.path, payload));
		} catch (e) {
			wipe(key);
			throw e;
		} finally {
			wipe(payload);
		}
	}

	async unlock(passphrase: Buffer): Promise<VaultStore> {
		const { salt, kdf } = headerKdf(readVaultFile(this.path).header);
		return this.decrypt(await deriveKey(passphrase, salt, kdf));
	}

	/** For a key cached in the system keychain. */
	unlockWithKey(key: Buffer): VaultStore {
		if (key.length !== KEY_BYTES) throw new VaultBadPassphrase();
		return this.decrypt(secureCopy(key));
	}

	/** Checks a passphrase against the file without keeping anything unlocked. */
	async verify(passphrase: Buffer): Promise<boolean> {
		try {
			(await this.unlock(passphrase)).lock();
			return true;
		} catch (e) {
			if (e instanceof VaultBadPassphrase) return false;
			throw e;
		}
	}
}
