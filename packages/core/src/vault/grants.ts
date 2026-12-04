import { createHash, randomBytes } from "node:crypto";
import { type VaultEntryMeta, zConnectorId } from "@houseview/protocol";
import { Document } from "yaml";
import type { ChangeRecord } from "../config/changes.js";
import { unifiedDiff } from "../config/preview.js";
import type { ExternalChange } from "../config/propose.js";
import {
	type ApplyResult,
	ConfigService,
	type TargetHandler,
	type TargetPreview,
} from "../config/service.js";
import type { ChangeMeta } from "../config/store.js";
import { isoUtc } from "../time.js";
import { ToolArgError, type ToolCaller, ToolFailed } from "../tools/context.js";
import type { VaultService } from "./service.js";
import { VaultLocked, type VaultStore } from "./store.js";
import { appendUsage } from "./usage.js";

/** The `file` of vault change records and the config resource behind grants. */
export const VAULT_RESOURCE = "vault";

/**
 * What the agent may see of an entry (vault_list, change records): no secret,
 * no username (decision 24), no note.
 */
export interface PublicEntry {
	name: string;
	kind: VaultEntryMeta["kind"];
	url: string | null;
	username_set: boolean;
	connectors: string[];
	created_at: string;
	updated_at: string;
	last_used_at: string | null;
	expires_at: string | null;
}

export function publicEntry(m: VaultEntryMeta): PublicEntry {
	return {
		name: m.name,
		kind: m.kind,
		url: m.url ?? null,
		username_set: m.username !== undefined && m.username !== "",
		connectors: [...m.connectors],
		created_at: m.created_at,
		updated_at: m.updated_at,
		last_used_at: m.last_used_at ?? null,
		expires_at: m.expires_at ?? null,
	};
}

/**
 * Hash of who may read what: the entries that are granted to any connector.
 * Adding, replacing or deleting an ungranted entry, and last_used_at, leave it
 * alone, so they never make a grant proposal stale or block its undo.
 */
export function grantsHash(entries: readonly VaultEntryMeta[]): string {
	const granted = entries
		.filter((e) => e.connectors.length > 0)
		.map((e) => [e.name, [...e.connectors].sort()])
		.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
	return createHash("sha256").update(JSON.stringify(granted)).digest("hex");
}

/** The unlocked store, or the "run houseview unlock" message as a tool failure. */
export function unlockedStore(vault: VaultService): VaultStore {
	if (vault.locked)
		throw new ToolFailed(
			vault.status().initialized
				? new VaultLocked().message
				: "还没有 Vault，请在终端执行 `houseview vault init`",
		);
	return vault.store();
}

/**
 * Change one entry and record it in changes.jsonl as file "vault" (public
 * metadata only; the config store redacts on top). `act` returns the entry
 * after the change, or null when it deleted it.
 */
export function changeVault(
	config: ConfigService,
	vault: VaultService,
	name: string,
	meta: ChangeMeta,
	act: (s: VaultStore) => VaultEntryMeta | null,
): ChangeRecord {
	const s = unlockedStore(vault);
	const before = s.has(name) ? s.meta(name) : null;
	const hBefore = grantsHash(s.list());
	const after = act(s);
	return config.store.recordExternal(
		VAULT_RESOURCE,
		meta,
		before && publicEntry(before),
		after && publicEntry(after),
		hBefore,
		grantsHash(s.list()),
	);
}

function entryYaml(m: VaultEntryMeta, connectors: string[]): string {
	return new Document({ name: m.name, kind: m.kind, connectors }).toString({
		lineWidth: 0,
	});
}

type GrantChange = Extract<
	ExternalChange,
	{ target: "vault_grant" | "vault_revoke" }
>;

function grantTarget(vault: VaultService): TargetHandler {
	const check = (c: GrantChange) => {
		const s = unlockedStore(vault);
		if (!zConnectorId.safeParse(c.connector).success)
			throw new ToolArgError(
				`连接器名只能用小写字母、数字、_ . -，最长 64：${c.connector.slice(0, 80)}`,
			);
		if (!s.has(c.entry))
			throw new ToolArgError(
				`Vault 里没有条目 ${c.entry}；先用 vault_input_link 让用户存进来`,
			);
		const m = s.meta(c.entry);
		const has = m.connectors.includes(c.connector);
		if (c.target === "vault_grant" && has)
			throw new ToolArgError(`${c.entry} 已经授权给 ${c.connector} 了`);
		if (c.target === "vault_revoke" && !has)
			throw new ToolArgError(`${c.entry} 没有授权给 ${c.connector}`);
		return { s, m };
	};
	return {
		preview(change): TargetPreview {
			const c = change as GrantChange;
			const { s, m } = check(c);
			const isGrant = c.target === "vault_grant";
			const after = isGrant
				? [...m.connectors, c.connector].sort()
				: m.connectors.filter((x) => x !== c.connector);
			const entries = s
				.list()
				.map((e) => (e.name === m.name ? { ...e, connectors: after } : e));
			const warnings: string[] = [];
			if (isGrant && m.kind === "login")
				warnings.push("这是个人账号，通常不该给连接器");
			if (isGrant && m.kind === "note")
				warnings.push("这是个人备注，通常不该给连接器");
			return {
				action: isGrant
					? `授权连接器 ${c.connector} 使用 Vault 条目 ${c.entry}`
					: `收回连接器 ${c.connector} 对 Vault 条目 ${c.entry} 的授权`,
				diff: unifiedDiff(entryYaml(m, m.connectors), entryYaml(m, after), {
					from: `vault/${m.name}（现在）`,
					to: `vault/${m.name}（改后）`,
				}),
				base_hashes: { [VAULT_RESOURCE]: grantsHash(s.list()) },
				after_hashes: { [VAULT_RESOURCE]: grantsHash(entries) },
				loosens: isGrant
					? [
							`连接器 ${c.connector} 能读取 Vault 条目 ${c.entry}（${m.kind}）的明文`,
						]
					: [],
				warnings,
			};
		},
		apply(change, meta, svc) {
			const c = change as GrantChange;
			check(c);
			const rec = changeVault(svc, vault, c.entry, meta, (s) =>
				c.target === "vault_grant"
					? s.grant(c.entry, c.connector)
					: s.revoke(c.entry, c.connector),
			);
			appendUsage(vault.home, {
				at: rec.at,
				name: c.entry,
				caller: "config",
				action: c.target === "vault_grant" ? "grant" : "revoke",
			});
			return rec;
		},
	};
}

/**
 * vault_delete as an internal proposal target, so it goes through the same
 * apply path as config changes: stale checks, the change log, and the confirm
 * gateway for clients that cannot confirm per tool (decision 4).
 */
interface DeleteChange {
	target: "vault_delete";
	entry: string;
}
const DELETE_TARGET = "vault_delete" as unknown as ExternalChange["target"];

function deleteTarget(vault: VaultService): TargetHandler {
	return {
		preview: () => {
			throw new ToolArgError("删除 Vault 条目用 vault_delete");
		},
		apply(change, meta, svc) {
			const c = change as unknown as DeleteChange;
			const rec = changeVault(svc, vault, c.entry, meta, (s) => {
				s.delete(c.entry);
				return null;
			});
			appendUsage(vault.home, {
				at: rec.at,
				name: c.entry,
				caller: "config",
				action: "delete",
			});
			return rec;
		},
	};
}

export type DeleteResult =
	| {
			status: "deleted";
			name: string;
			change_id: string;
			reminder: string;
			warnings: string[];
	  }
	| {
			status: "awaiting_confirmation";
			via: string;
			proposal_id: string;
			reminder: string;
			warnings: string[];
	  };

/** vault_delete: an internal proposal applied at once (or sent to the gateway). */
export async function deleteEntry(
	config: ConfigService,
	vault: VaultService,
	name: string,
	caller: ToolCaller,
): Promise<DeleteResult> {
	const s = unlockedStore(vault);
	if (!s.has(name)) throw new ToolArgError(`Vault 里没有条目 ${name}`);
	const m = s.meta(name);
	const where = m.url ? m.url : "这个 key 的来源方";
	const reminder =
		m.kind === "login"
			? `这只删掉 Houseview 里的副本；如果担心泄露，请到 ${where} 把这个账号的密码也改掉`
			: `这只删掉 Houseview 里的副本；请到 ${where} 那里也作废这个 key`;
	const warnings: string[] = [];
	if (config.config().push.channels.telegram?.vault_entry === name)
		warnings.push(
			"Telegram 推送用的就是这个条目，删了之后推送会停，直到重新存入",
		);
	if (m.connectors.length > 0)
		warnings.push(`连接器 ${m.connectors.join("、")} 之后取不到它`);
	const action = `删除 Vault 条目 ${name}（${m.kind}）`;
	const id = `proposal_${randomBytes(6).toString("hex")}`;
	config.state.proposalPut({
		id,
		change: { target: "vault_delete", entry: name } satisfies DeleteChange,
		preview: {
			action,
			summary: [action, ...warnings.map((w) => `注意：${w}`)].join("\n"),
		},
		baseHashes: { [VAULT_RESOURCE]: grantsHash(s.list()) },
		client: caller.client ?? null,
		expiresAt: isoUtc(config.now().plus({ minutes: 30 })),
	});
	const r: ApplyResult = await config.apply(id, caller);
	if (r.status === "awaiting_confirmation") return { ...r, reminder, warnings };
	return {
		status: "deleted",
		name,
		change_id: r.change_id,
		reminder,
		warnings,
	};
}

/** Undo of a vault record: put the connectors back as they were. */
function undoRecord(
	vault: VaultService,
	rec: ChangeRecord,
	meta: ChangeMeta,
	svc: ConfigService,
): ChangeRecord {
	const before = rec.before as PublicEntry | null;
	const after = rec.after as PublicEntry | null;
	if (after === null)
		throw new ToolFailed(
			"删掉的 Vault 条目没法撤销（明文已经不在了），需要的话用 vault_input_link 让用户重新存",
		);
	const was = new Set(before?.connectors ?? []);
	const now = new Set(after.connectors);
	const s = unlockedStore(vault);
	if (!s.has(after.name))
		throw new ToolFailed(`Vault 条目 ${after.name} 已经不在了，没法撤销`);
	const out = changeVault(svc, vault, after.name, meta, (st) => {
		let m = st.meta(after.name);
		for (const c of now) if (!was.has(c)) m = st.revoke(after.name, c);
		for (const c of was) if (!now.has(c)) m = st.grant(after.name, c);
		return m;
	});
	for (const c of new Set([...was, ...now]))
		if (was.has(c) !== now.has(c))
			appendUsage(vault.home, {
				at: out.at,
				name: after.name,
				caller: "config",
				action: was.has(c) ? "grant" : "revoke",
			});
	return out;
}

/**
 * Hooks the vault into conversational config (plan 6 C5): vault_grant and
 * vault_revoke targets, the internal vault_delete target, the "vault" resource
 * for stale and undo checks, the redactor for changes.jsonl, and
 * limits.env_secrets (decision 6). Returns a function that undoes the reload hook.
 */
export function connectVaultConfig(
	config: ConfigService,
	vault: VaultService,
): () => void {
	config.store.setRedactor((v) => vault.redactor.redactJson(v));
	const grants = grantTarget(vault);
	config.registerTarget("vault_grant", grants);
	config.registerTarget("vault_revoke", grants);
	config.registerTarget(DELETE_TARGET, deleteTarget(vault));
	config.registerResource(VAULT_RESOURCE, {
		hash: () => grantsHash(unlockedStore(vault).list()),
		undo: (rec, meta, svc) => undoRecord(vault, rec, meta, svc),
	});
	const env = vault.env;
	const sync = (on: boolean) => vault.secrets.setEnv(on ? env : null);
	sync(config.config().limits.env_secrets);
	return config.store.onReload((c) => sync(c.limits.env_secrets));
}

/** DEFAULT_MODULES.vault: the vault, hooked into config when the daemon runs one. */
export function connectedVault(
	vault: VaultService,
	config: ConfigService | undefined,
): VaultService {
	if (config instanceof ConfigService) connectVaultConfig(config, vault);
	return vault;
}
