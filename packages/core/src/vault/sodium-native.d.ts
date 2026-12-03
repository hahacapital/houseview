// The subset of sodium-native 5.x the vault uses (the package ships no types).
declare module "sodium-native" {
	/** Guarded memory from sodium_malloc; `secure` is true for such buffers. */
	export interface SecureBuffer extends Buffer {
		readonly secure: true;
	}
	export function sodium_malloc(size: number): SecureBuffer;
	export function sodium_memzero(buf: Buffer): void;
	export function randombytes_buf(buf: Buffer): void;

	export const crypto_pwhash_ALG_ARGON2ID13: number;
	export const crypto_pwhash_SALTBYTES: number;
	export const crypto_pwhash_OPSLIMIT_MIN: number;
	export const crypto_pwhash_OPSLIMIT_INTERACTIVE: number;
	export const crypto_pwhash_OPSLIMIT_MODERATE: number;
	export const crypto_pwhash_MEMLIMIT_MIN: number;
	export const crypto_pwhash_MEMLIMIT_INTERACTIVE: number;
	export const crypto_pwhash_MEMLIMIT_MODERATE: number;
	export function crypto_pwhash_async(
		out: Buffer,
		passwd: Buffer,
		salt: Buffer,
		opslimit: number,
		memlimit: number,
		alg: number,
		cb: (err: Error | null) => void,
	): void;

	export const crypto_aead_xchacha20poly1305_ietf_KEYBYTES: number;
	export const crypto_aead_xchacha20poly1305_ietf_NPUBBYTES: number;
	export const crypto_aead_xchacha20poly1305_ietf_ABYTES: number;
	/** Returns the ciphertext length written into `c`. */
	export function crypto_aead_xchacha20poly1305_ietf_encrypt(
		c: Buffer,
		m: Buffer,
		ad: Buffer | null,
		nsec: null,
		npub: Buffer,
		k: Buffer,
	): number;
	/** Returns the message length written into `m`; throws when verification fails. */
	export function crypto_aead_xchacha20poly1305_ietf_decrypt(
		m: Buffer,
		nsec: null,
		c: Buffer,
		ad: Buffer | null,
		npub: Buffer,
		k: Buffer,
	): number;
}
