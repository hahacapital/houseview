import { createHash } from "node:crypto";

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Deterministic PRNG seeded from the first 4 bytes (big-endian uint32) of sha256(key). */
export function rngFor(key: string): () => number {
	const seed = createHash("sha256").update(key).digest().readUInt32BE(0);
	return mulberry32(seed);
}

export function choice<T>(r: () => number, xs: T[]): T {
	if (xs.length === 0) throw new Error("choice from empty array");
	return xs[Math.floor(r() * xs.length)] as T;
}
