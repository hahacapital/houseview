import type { VaultService } from "./service.js";

/** Plaintexts shorter than this are not replaced (too many false hits). */
export const REDACT_MIN_CHARS = 8;

/** The encodings a secret commonly shows up in: as is, base64, URL-encoded. */
function forms(secret: string): string[] {
	const b = Buffer.from(secret, "utf8");
	const uri = encodeURIComponent(secret);
	const out = new Set([
		secret,
		b.toString("base64"),
		b.toString("base64").replace(/=+$/, ""),
		b.toString("base64url"),
		uri,
		uri.replace(/%20/g, "+"),
	]);
	return [...out].filter((f) => f.length >= REDACT_MIN_CHARS);
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replaces every vault plaintext (and its base64 / URL-encoded forms) with
 * `[vault:<name>]`. The table is rebuilt lazily after any vault change and
 * emptied on lock — locked, no connector can obtain plaintext, so there is
 * nothing to replace. Everything written to disk or sent out (logs, RPC
 * replies, runs/, pushes, changes.jsonl) goes through here first.
 *
 * Note: the table itself holds the plaintexts as JS strings for as long as the
 * vault is unlocked; regex matching needs them in that form.
 */
export class Redactor {
	private re: RegExp | null = null;
	private names = new Map<string, string>();
	private dirty = true;

	constructor(private readonly vault: VaultService) {
		vault.onChange(() => {
			this.dirty = true;
			this.re = null;
			this.names = new Map();
		});
	}

	private rebuild(): void {
		this.dirty = false;
		this.re = null;
		this.names = new Map();
		if (this.vault.locked) return;
		const pairs: [string, string][] = [];
		for (const { name, secret } of this.vault.store().secrets()) {
			const s = secret.toString("utf8");
			if ([...s].length < REDACT_MIN_CHARS) continue;
			for (const f of forms(s)) pairs.push([f, name]);
		}
		if (pairs.length === 0) return;
		// Longest first, so a secret that is a prefix of another never splits it.
		pairs.sort((a, b) => b[0].length - a[0].length);
		for (const [f, n] of pairs) if (!this.names.has(f)) this.names.set(f, n);
		this.re = new RegExp([...this.names.keys()].map(escapeRe).join("|"), "g");
	}

	redact(s: string): string {
		if (this.dirty) this.rebuild();
		const re = this.re;
		if (re === null || s.length < REDACT_MIN_CHARS) return s;
		return s.replace(re, (m) => `[vault:${this.names.get(m) ?? "?"}]`);
	}

	/** Deep copy with every string (values and keys) redacted; non-plain objects pass through. */
	redactJson<T>(v: T): T {
		if (this.dirty) this.rebuild();
		if (this.re === null) return v;
		const walk = (x: unknown): unknown => {
			if (typeof x === "string") return this.redact(x);
			if (Array.isArray(x)) return x.map(walk);
			if (x !== null && typeof x === "object") {
				const proto = Object.getPrototypeOf(x);
				if (proto !== Object.prototype && proto !== null) return x;
				const out: Record<string, unknown> = {};
				for (const [k, val] of Object.entries(x))
					out[this.redact(k)] = walk(val);
				return out;
			}
			return x;
		};
		return walk(v) as T;
	}
}

/** Redacts with the daemon's vault when there is one; the identity otherwise. */
export function redactText(svc: { vault?: VaultService }, s: string): string {
	return svc.vault ? svc.vault.redactor.redact(s) : s;
}

export function redactJson<T>(svc: { vault?: VaultService }, v: T): T {
	return svc.vault ? svc.vault.redactor.redactJson(v) : v;
}
