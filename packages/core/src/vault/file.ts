import { randomBytes as nodeRandom } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
	KDF_LIMITS,
	NONCE_BYTES,
	SALT_BYTES,
	type VaultKdf,
} from "./crypto.js";

/**
 * vault.bin: one JSON header line, "\n", then the ciphertext. The header bytes
 * (without the newline) are the AEAD additional data, so editing any of them
 * makes decryption fail.
 */
const zB64 = (n: number) =>
	z
		.string()
		.regex(/^[A-Za-z0-9+/]+={0,2}$/)
		.refine((s) => Buffer.from(s, "base64").length === n);

export const zVaultHeader = z.strictObject({
	v: z.literal(1),
	kdf: z.strictObject({
		alg: z.literal("argon2id13"),
		salt: zB64(SALT_BYTES),
		ops: z.number().int().min(KDF_LIMITS.opsMin).max(KDF_LIMITS.opsMax),
		mem: z.number().int().min(KDF_LIMITS.memMin).max(KDF_LIMITS.memMax),
	}),
	nonce: zB64(NONCE_BYTES),
});
export type VaultHeader = z.infer<typeof zVaultHeader>;

export class VaultCorrupt extends Error {
	constructor(path: string, why: string) {
		super(`Vault 文件 ${path} 格式不对：${why}`);
		this.name = "VaultCorrupt";
	}
}

export interface VaultFile {
	header: VaultHeader;
	/** The exact header bytes, used as additional data. */
	ad: Buffer;
	ciphertext: Buffer;
}

export function headerKdf(h: VaultHeader): { salt: Buffer; kdf: VaultKdf } {
	return {
		salt: Buffer.from(h.kdf.salt, "base64"),
		kdf: { ops: h.kdf.ops, mem: h.kdf.mem },
	};
}

export function readVaultFile(path: string): VaultFile {
	const b = readFileSync(path);
	const nl = b.indexOf(0x0a);
	if (nl <= 0) throw new VaultCorrupt(path, "没有文件头");
	const ad = Buffer.from(b.subarray(0, nl));
	let raw: unknown;
	try {
		raw = JSON.parse(ad.toString("utf8"));
	} catch {
		throw new VaultCorrupt(path, "文件头不是 JSON");
	}
	const h = zVaultHeader.safeParse(raw);
	if (!h.success) throw new VaultCorrupt(path, "文件头字段不对");
	return { header: h.data, ad, ciphertext: Buffer.from(b.subarray(nl + 1)) };
}

export function encodeVaultFile(
	header: VaultHeader,
	ciphertextFor: (ad: Buffer) => Buffer,
): Buffer {
	const ad = Buffer.from(JSON.stringify(header), "utf8");
	return Buffer.concat([ad, Buffer.from("\n"), ciphertextFor(ad)]);
}

/** Writes `data` to `path` with mode 0600 from the first byte: temp file, fsync, rename. */
export type VaultWriter = (path: string, data: Buffer) => void;

export const atomicWrite0600: VaultWriter = (path, data) => {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tmp = join(
		dir,
		`.${basename(path)}.${nodeRandom(6).toString("hex")}.tmp`,
	);
	const fd = openSync(tmp, "wx", 0o600);
	try {
		writeSync(fd, data);
		fsyncSync(fd);
	} catch (e) {
		closeSync(fd);
		unlinkSync(tmp);
		throw e;
	}
	closeSync(fd);
	renameSync(tmp, path);
	try {
		const dfd = openSync(dir, "r");
		try {
			fsyncSync(dfd);
		} finally {
			closeSync(dfd);
		}
	} catch {
		/* directory fsync is best effort (not supported everywhere) */
	}
};
