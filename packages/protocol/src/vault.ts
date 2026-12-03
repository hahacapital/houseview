import { z } from "zod";
import { zUtc } from "./decimal.js";

/** What an entry is for. Personal `login`/`note` entries go to no connector by default. */
export const zVaultKind = z.enum([
	"connector_key",
	"oauth_token",
	"login",
	"note",
]);
export type VaultKind = z.infer<typeof zVaultKind>;

/** Entry name: a lowercase slug, also used in `[vault:<name>]` redaction marks. */
export const zVaultName = z
	.string()
	.regex(
		/^[a-z0-9][a-z0-9_.-]{0,63}$/,
		"名称只能用小写字母、数字、_ . -，最长 64",
	);

/**
 * Connector ids that may be granted an entry: a built-in connector (same
 * alphabet as entry names) or an agent-written one, `agent:<id>` (plan 6 I2).
 */
export const zConnectorId = z.union([
	zVaultName,
	z.string().regex(/^agent:[a-z0-9][a-z0-9_-]{0,63}$/),
]);

/**
 * Everything about an entry except its secret. Kept inside the encrypted file
 * with the secret, so nothing (not even the name) is visible outside it.
 */
export const zVaultEntryMeta = z.object({
	name: zVaultName,
	kind: zVaultKind,
	url: z.string().max(2000).optional(),
	username: z.string().max(500).optional(),
	note: z.string().max(2000).optional(),
	connectors: z.array(zConnectorId).max(50),
	created_at: zUtc,
	updated_at: zUtc,
	expires_at: zUtc.optional(),
	last_used_at: zUtc.optional(),
});
export type VaultEntryMeta = z.infer<typeof zVaultEntryMeta>;

/** What a caller may set when saving an entry; timestamps are the store's. */
export const zVaultPutMeta = zVaultEntryMeta
	.omit({ name: true, created_at: true, updated_at: true, last_used_at: true })
	.extend({ connectors: zVaultEntryMeta.shape.connectors.optional() });
export type VaultPutMeta = z.infer<typeof zVaultPutMeta>;

export const zVaultUsageAction = z.enum([
	"get",
	"view",
	"copy",
	"put",
	"delete",
	"grant",
	"revoke",
]);

/** One line of vault/usage.jsonl. Never holds plaintext. */
export const zVaultUsage = z.object({
	at: zUtc,
	name: zVaultName,
	/** Connector id, `<id>(env)` for an environment fallback, or `page`/`cli`. */
	caller: z.string().max(100),
	action: zVaultUsageAction,
});
export type VaultUsage = z.infer<typeof zVaultUsage>;

/** Vault passphrases: only ever sent over the 0600 unix socket, never via MCP. */
const zPassphrase = z.string().min(1).max(1024);

/** Params of the vault.* daemon methods (all main-only). */
export const zVaultRpcParams = {
	"vault.init": z.object({ passphrase: zPassphrase, remember: z.boolean() }),
	"vault.unlock": z.object({ passphrase: zPassphrase, remember: z.boolean() }),
	"vault.lock": z.object({ forget: z.boolean().optional() }),
	"vault.status": z.object({}),
} as const;

export const zVaultStatus = z.object({
	initialized: z.boolean(),
	locked: z.boolean(),
	entries: z.number().int().optional(),
	/** A system keychain is available to remember the unlocked key. */
	keychain: z.boolean(),
});
export type VaultStatus = z.infer<typeof zVaultStatus>;
