import sodium, { type SecureBuffer } from "sodium-native";

/** Argon2id cost. Stored in the file header so it can be raised later. */
export interface VaultKdf {
	ops: number;
	mem: number;
}

/** Production default (~0.5–1 s, 256 MiB). */
export const KDF_MODERATE: VaultKdf = {
	ops: sodium.crypto_pwhash_OPSLIMIT_MODERATE,
	mem: sodium.crypto_pwhash_MEMLIMIT_MODERATE,
};

/** Faster cost for tests. */
export const KDF_INTERACTIVE: VaultKdf = {
	ops: sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE,
	mem: sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE,
};

/** Bounds a header may claim, so a tampered file cannot ask for terabytes. */
export const KDF_LIMITS = {
	opsMin: sodium.crypto_pwhash_OPSLIMIT_MIN,
	opsMax: 64,
	memMin: sodium.crypto_pwhash_MEMLIMIT_MIN,
	memMax: 4 * 1024 ** 3,
};

export const KEY_BYTES = sodium.crypto_aead_xchacha20poly1305_ietf_KEYBYTES;
export const NONCE_BYTES = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
export const SALT_BYTES = sodium.crypto_pwhash_SALTBYTES;
const MAC_BYTES = sodium.crypto_aead_xchacha20poly1305_ietf_ABYTES;

export type { SecureBuffer };

/** A zeroed buffer in guarded memory (sodium_malloc). */
export function secureAlloc(n: number): SecureBuffer {
	return sodium.sodium_malloc(n);
}

/** A copy of `b` in guarded memory. */
export function secureCopy(b: Buffer): SecureBuffer {
	const s = sodium.sodium_malloc(b.length);
	b.copy(s);
	return s;
}

export function wipe(b: Buffer): void {
	sodium.sodium_memzero(b);
}

export function randomBytes(n: number): Buffer {
	const b = Buffer.alloc(n);
	sodium.randombytes_buf(b);
	return b;
}

/** Argon2id13 on libsodium's worker thread, so the daemon's event loop keeps running. */
export function deriveKey(
	passphrase: Buffer,
	salt: Buffer,
	kdf: VaultKdf,
): Promise<SecureBuffer> {
	const key = sodium.sodium_malloc(KEY_BYTES);
	return new Promise((resolve, reject) => {
		sodium.crypto_pwhash_async(
			key,
			passphrase,
			salt,
			kdf.ops,
			kdf.mem,
			sodium.crypto_pwhash_ALG_ARGON2ID13,
			(err) => {
				if (err) {
					sodium.sodium_memzero(key);
					reject(err);
				} else resolve(key);
			},
		);
	});
}

/** XChaCha20-Poly1305 with `ad` authenticated but not encrypted. */
export function seal(
	key: Buffer,
	nonce: Buffer,
	plaintext: Buffer,
	ad: Buffer,
): Buffer {
	const c = Buffer.alloc(plaintext.length + MAC_BYTES);
	sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
		c,
		plaintext,
		ad,
		null,
		nonce,
		key,
	);
	return c;
}

/** Decrypts into guarded memory; null when the key, nonce, ad or ciphertext are wrong. */
export function unseal(
	key: Buffer,
	nonce: Buffer,
	ciphertext: Buffer,
	ad: Buffer,
): SecureBuffer | null {
	if (ciphertext.length < MAC_BYTES) return null;
	const m = sodium.sodium_malloc(ciphertext.length - MAC_BYTES);
	try {
		sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
			m,
			null,
			ciphertext,
			ad,
			nonce,
			key,
		);
		return m;
	} catch {
		sodium.sodium_memzero(m);
		return null;
	}
}
