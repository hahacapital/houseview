import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { type VaultUsage, zVaultUsage } from "@houseview/protocol";
import { appendJsonl, readJsonl } from "../store/files.js";

export function usagePath(home: string): string {
	return join(home, "vault", "usage.jsonl");
}

/** Appends one line to vault/usage.jsonl (0600). Records who used which entry, never plaintext. */
export function appendUsage(home: string, u: VaultUsage): void {
	const rec = zVaultUsage.parse(u);
	const p = usagePath(home);
	closeSync(openSync(p, "a", 0o600));
	appendJsonl(p, [rec]);
}

export function readUsage(home: string): VaultUsage[] {
	return readJsonl(usagePath(home)).map((r) => zVaultUsage.parse(r));
}
