import { randomBytes } from "node:crypto";
import type { VaultKind } from "@houseview/protocol";

export type LinkKind = "input" | "view";

export interface InputLinkParams {
	name: string;
	kind: VaultKind;
	/** Shows an unticked "allow <connector>" box on the page (decision 5). */
	for_connector?: string;
	url?: string;
}
export interface ViewLinkParams {
	name: string;
}
export type LinkParams<K extends LinkKind> = K extends "input"
	? InputLinkParams
	: ViewLinkParams;

export interface Link {
	token: string;
	kind: LinkKind;
	params: InputLinkParams | ViewLinkParams;
	expiresAt: number;
	/** Set by the one successful POST. */
	used: boolean;
	/** Wrong passphrases on a view link; the link dies at MAX_FAILURES. */
	failures: number;
	/** A passphrase check is running (one at a time per link). */
	busy: boolean;
	/** One-time token the view page posts back when the user copies. */
	copyToken?: string;
	copyUsed?: boolean;
}

export const LINK_TTL_MS = 5 * 60_000;
export const MAX_FAILURES = 3;
/** Dead links answer 410 (not 404) for this long, then are forgotten. */
const KEEP_DEAD_MS = 60 * 60_000;

export function newToken(): string {
	return randomBytes(32).toString("base64url");
}

/**
 * One-time links, in memory only: a daemon restart invalidates them all.
 * A link is live until it expires, is used by its POST, or (view) runs out
 * of passphrase tries.
 */
export class LinkTable {
	private readonly links = new Map<string, Link>();

	constructor(
		private readonly now: () => number,
		private readonly ttlMs = LINK_TTL_MS,
	) {}

	create<K extends LinkKind>(kind: K, params: LinkParams<K>): Link {
		this.sweep();
		const l: Link = {
			token: newToken(),
			kind,
			params,
			expiresAt: this.now() + this.ttlMs,
			used: false,
			failures: 0,
			busy: false,
		};
		this.links.set(l.token, l);
		return l;
	}

	/** undefined: never issued (404). "gone": expired, used or failed out (410). */
	lookup(kind: LinkKind, token: string): Link | "gone" | undefined {
		const l = this.links.get(token);
		if (!l || l.kind !== kind) return undefined;
		return this.isLive(l) ? l : "gone";
	}

	/** The view link's copy callback: valid after the view, until expiry, once. */
	lookupCopy(token: string): Link | "gone" | undefined {
		const l = this.links.get(token);
		if (l?.kind !== "view") return undefined;
		if (this.now() >= l.expiresAt || !l.used || l.copyUsed) return "gone";
		return l;
	}

	isLive(l: Link): boolean {
		return !l.used && l.failures < MAX_FAILURES && this.now() < l.expiresAt;
	}

	hasLive(): boolean {
		for (const l of this.links.values()) if (this.isLive(l)) return true;
		return false;
	}

	/** Latest expiry among links still in the table (copy callbacks count). */
	lastExpiry(): number {
		let t = 0;
		for (const l of this.links.values()) t = Math.max(t, l.expiresAt);
		return t;
	}

	sweep(): void {
		const now = this.now();
		for (const [k, l] of this.links)
			if (now > l.expiresAt + KEEP_DEAD_MS) this.links.delete(k);
	}

	clear(): void {
		this.links.clear();
	}
}
