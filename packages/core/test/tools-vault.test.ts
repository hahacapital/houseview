import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { readChanges } from "../src/config/changes.js";
import type { PendingConfirmation } from "../src/config/service.js";
import type { DaemonServices } from "../src/daemon/services.js";
import type { SecretProvider } from "../src/secrets.js";
import { connectVaultConfig } from "../src/vault/grants.js";
import { VaultNotAuthorized } from "../src/vault/provider.js";
import { VaultService } from "../src/vault/service.js";
import { readUsage } from "../src/vault/usage.js";
import { WebServer } from "../src/web/server.js";
import { codeOf, type Loose, setup } from "./support/config-env.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

const PASS = "hv-test-passphrase-42";
const USERNAME = "someone@example.com";
const NOTE = "recovery codes are in the drawer";

const closers: (() => Promise<unknown>)[] = [];
const homes: string[] = [];
afterEach(async () => {
	for (const c of closers.splice(0).reverse()) await c();
	// Every test stores the fake secret; it must be nowhere under the home.
	for (const h of homes.splice(0))
		for (const s of [FAKE_SECRET, PASS])
			expect(filesContaining(h, s), s).toEqual([]);
});

/** Environment variables as the vault's fallback, without touching process.env. */
class FakeEnv implements SecretProvider {
	constructor(private readonly vars: Record<string, string>) {}
	get(name: string): string {
		const v = this.vars[name];
		if (v === undefined) throw new Error(`no ${name}`);
		return v;
	}
}

async function vaultEnv(
	o: { unlocked?: boolean; service?: Parameters<typeof setup>[0] } = {},
) {
	const t = setup(o.service);
	homes.push(t.home);
	const clock = () => t.svc.now();
	const vault = new VaultService({
		home: t.home,
		clock,
		kdf: KDF_TEST,
		keychain: null,
		env: new FakeEnv({ fred: "env-value-0123456789" }),
	});
	await vault.init(Buffer.from(PASS), false);
	const web = new WebServer({
		vault,
		home: t.home,
		clock,
		now: () => clock().toMillis(),
		config: t.svc,
	});
	const disconnect = connectVaultConfig(t.svc, vault);
	t.ctx.services = {
		config: t.svc,
		vault,
		web,
	} as unknown as DaemonServices;
	closers.push(async () => {
		disconnect();
		await web.close();
		await vault.lock();
	});
	if (o.unlocked === false) await vault.lock();
	const put = (
		name: string,
		kind: "connector_key" | "login" | "note" = "connector_key",
		extra: Loose = {},
	) =>
		vault
			.store()
			.put(name, { kind, connectors: [], ...extra }, Buffer.from(FAKE_SECRET));
	return { ...t, vault, web, put };
}

type Env = Awaited<ReturnType<typeof vaultEnv>>;
const call = (t: Env, name: string, args: unknown = {}, client?: string) =>
	t.call(name, args, "all", client) as Promise<Loose>;

/** POST to a vault page the way its script does (same Host and Origin). */
function post(url: string, body: unknown): Promise<{ status: number }> {
	const u = new URL(url);
	const data = JSON.stringify(body);
	return new Promise((resolve, reject) => {
		const r = http.request(
			{
				host: u.hostname,
				port: u.port,
				path: u.pathname,
				method: "POST",
				headers: {
					origin: u.origin,
					"content-type": "application/json",
				},
			},
			(res) => {
				res.resume();
				res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
			},
		);
		r.on("error", reject);
		r.end(data);
	});
}

const grant = (entry: string, connector: string) => ({
	target: "vault_grant",
	entry,
	connector,
});
const revoke = (entry: string, connector: string) => ({
	target: "vault_revoke",
	entry,
	connector,
});

describe("vault_list", () => {
	test("metadata only: no secret, username or note", async () => {
		const t = await vaultEnv();
		t.put("gmail", "login", {
			url: "https://mail.example.com",
			username: USERNAME,
			note: NOTE,
		});
		t.put("fred");
		t.vault.store().grant("fred", "fred");
		const r = await call(t, "vault_list");
		expect(r.locked).toBe(false);
		const text = JSON.stringify(r);
		for (const s of [FAKE_SECRET, USERNAME, NOTE])
			expect(text).not.toContain(s);
		expect(r.entries).toEqual([
			{
				name: "fred",
				kind: "connector_key",
				url: null,
				username_set: false,
				connectors: ["fred"],
				created_at: "2026-12-03T10:00:00Z",
				updated_at: "2026-12-03T10:00:00Z",
				last_used_at: null,
				expires_at: null,
			},
			{
				name: "gmail",
				kind: "login",
				url: "https://mail.example.com",
				username_set: true,
				connectors: [],
				created_at: "2026-12-03T10:00:00Z",
				updated_at: "2026-12-03T10:00:00Z",
				last_used_at: null,
				expires_at: null,
			},
		]);
	});

	test("locked: locked true, no entries, and how to unlock", async () => {
		const t = await vaultEnv({ unlocked: false });
		const r = await call(t, "vault_list");
		expect(r).toMatchObject({ initialized: true, locked: true, entries: [] });
		expect(r.hint).toContain("houseview unlock");
	});

	test("the other vault tools say the vault is locked", async () => {
		const t = await vaultEnv({ unlocked: false });
		for (const [name, args] of [
			["vault_input_link", { name: "fred", kind: "connector_key" }],
			["vault_view_link", { name: "fred" }],
			["vault_delete", { name: "fred" }],
		] as const) {
			const r = await codeOf(call(t, name, args));
			expect(r?.[0], name).toBe("failed");
			expect(r?.[2], name).toContain("houseview unlock");
		}
	});
});

describe("vault_input_link", () => {
	test("the page saves the entry and vault_list then shows it", async () => {
		const t = await vaultEnv();
		const link = await call(t, "vault_input_link", {
			name: "fred",
			kind: "connector_key",
			url: "https://fred.stlouisfed.org",
		});
		expect(link).toMatchObject({ replacing: false });
		expect(link.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/input\//);
		expect(link.ssh_hint).toMatch(/^ssh -L /);
		expect(link.expires_at).toBe("2026-12-03T10:05:00Z");
		expect((await post(link.url, { secret: FAKE_SECRET })).status).toBe(200);
		const r = await call(t, "vault_list");
		expect(r.entries).toMatchObject([
			{ name: "fred", url: "https://fred.stlouisfed.org", connectors: [] },
		]);
		// A put without a grant is not a config change.
		expect(readChanges(t.home)).toEqual([]);
	});

	test("an existing entry is a replacement; its kind must match", async () => {
		const t = await vaultEnv();
		t.put("fred");
		const link = await call(t, "vault_input_link", {
			name: "fred",
			kind: "connector_key",
		});
		expect(link.replacing).toBe(true);
		const r = await codeOf(
			call(t, "vault_input_link", { name: "fred", kind: "login" }),
		);
		expect(r?.[0]).toBe("invalid_args");
		expect(r?.[2]).toContain("connector_key");
	});

	test("ticking the page's grant box is recorded as a config change", async () => {
		const t = await vaultEnv();
		const link = await call(t, "vault_input_link", {
			name: "fred",
			kind: "connector_key",
			for_connector: "fred",
		});
		expect(
			(
				await post(link.url, {
					secret: FAKE_SECRET,
					grant: true,
					passphrase: PASS,
				})
			).status,
		).toBe(200);
		expect(t.vault.secrets.get("fred", "fred")).toBe(FAKE_SECRET);
		const ch = readChanges(t.home);
		expect(ch).toHaveLength(1);
		expect(ch[0]).toMatchObject({
			file: "vault",
			source: "manual_edit",
			before: null,
			after: { name: "fred", connectors: ["fred"] },
		});
		expect(ch[0]?.note).toContain("输入页");
		// Undo takes the grant back (the entry stays).
		const u = await call(t, "config_undo");
		expect(u.status).toBe("undone");
		expect(() => t.vault.secrets.get("fred", "fred")).toThrow(
			VaultNotAuthorized,
		);
		expect(t.vault.store().has("fred")).toBe(true);
	});
});

describe("vault_view_link", () => {
	test("a link for an existing entry; unknown names are refused", async () => {
		const t = await vaultEnv();
		t.put("fred");
		const link = await call(t, "vault_view_link", { name: "fred" });
		expect(link.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/view\//);
		expect(link.ssh_hint).toMatch(/^ssh -L /);
		expect(link.expires_at).toBe("2026-12-03T10:05:00Z");
		const r = await codeOf(call(t, "vault_view_link", { name: "nope" }));
		expect(r?.[0]).toBe("invalid_args");
	});
});

describe("vault_delete", () => {
	test("deletes, records metadata only and reminds to revoke at the source", async () => {
		const t = await vaultEnv();
		t.put("gmail", "login", {
			url: "https://mail.example.com",
			username: USERNAME,
			note: NOTE,
		});
		const r = await call(t, "vault_delete", { name: "gmail" });
		expect(r.status).toBe("deleted");
		expect(r.reminder).toContain("https://mail.example.com");
		expect(t.vault.store().has("gmail")).toBe(false);
		const ch = readChanges(t.home);
		expect(ch).toHaveLength(1);
		expect(ch[0]).toMatchObject({
			id: r.change_id,
			file: "vault",
			source: "proposal",
			before: { name: "gmail", kind: "login", username_set: true },
			after: null,
		});
		const text = readFileSync(join(t.home, "config", "changes.jsonl"), "utf8");
		for (const s of [USERNAME, NOTE]) expect(text).not.toContain(s);
		expect(readUsage(t.home).map((u) => u.action)).toEqual(["delete"]);
		// A deleted secret cannot come back by undo.
		const u = await codeOf(call(t, "config_undo"));
		expect(u?.[0]).toBe("failed");
		expect(u?.[2]).toContain("vault_input_link");
	});

	test("unknown entries are invalid_args", async () => {
		const t = await vaultEnv();
		const r = await codeOf(call(t, "vault_delete", { name: "nope" }));
		expect(r?.[0]).toBe("invalid_args");
	});

	test("warns when the Telegram channel uses the entry", async () => {
		const t = await vaultEnv({
			service: {
				files: {
					push: "channels:\n  telegram:\n    vault_entry: telegram_bot\n",
				},
			},
		});
		t.put("telegram_bot");
		const r = await call(t, "vault_delete", { name: "telegram_bot" });
		expect(r.warnings.join("")).toContain("Telegram");
	});

	test("a client without per-tool confirmation goes through the gateway", async () => {
		const asked: PendingConfirmation[] = [];
		const t = await vaultEnv({
			service: { service: { clientsWithoutToolConfirm: ["codex-mcp-client"] } },
		});
		t.svc.setConfirmGateway({
			request: (p) => {
				asked.push(p);
				return { via: "telegram" };
			},
		});
		t.put("fred");
		const r = await call(
			t,
			"vault_delete",
			{ name: "fred" },
			"codex-mcp-client",
		);
		expect(r).toMatchObject({
			status: "awaiting_confirmation",
			via: "telegram",
		});
		expect(asked[0]?.action).toContain("fred");
		expect(t.vault.store().has("fred")).toBe(true);
		t.svc.applyConfirmed(r.proposal_id, "telegram_confirm");
		expect(t.vault.store().has("fred")).toBe(false);
		expect(readChanges(t.home)[0]).toMatchObject({
			file: "vault",
			source: "telegram_confirm",
		});
	});
});

describe("vault grants through config_propose", () => {
	test("grant: flagged as loosening, applied, then undone", async () => {
		const t = await vaultEnv();
		t.put("fred");
		expect(() => t.vault.secrets.get("fred", "fred")).toThrow(
			VaultNotAuthorized,
		);
		const p = await t.propose(grant("fred", "fred"));
		expect(p.preview.loosens).toHaveLength(1);
		expect(p.preview.loosens[0]).toContain("fred");
		expect(p.preview.summary).toContain("⚠ 放宽");
		expect(p.preview.diff).toContain("+");
		const a = await call(t, "config_apply", { proposal_id: p.proposal_id });
		expect(a.status).toBe("applied");
		expect(t.vault.secrets.get("fred", "fred")).toBe(FAKE_SECRET);
		expect(readChanges(t.home)[0]).toMatchObject({
			id: a.change_id,
			file: "vault",
			source: "proposal",
			before: { name: "fred", connectors: [] },
			after: { name: "fred", connectors: ["fred"] },
		});
		const u = await call(t, "config_undo");
		expect(u.status).toBe("undone");
		expect(() => t.vault.secrets.get("fred", "fred")).toThrow(
			VaultNotAuthorized,
		);
		expect(readUsage(t.home).map((x) => x.action)).toEqual([
			"grant",
			"get",
			"revoke",
		]);
	});

	test("a personal entry gets an extra warning", async () => {
		const t = await vaultEnv();
		t.put("gmail", "login");
		const p = await t.propose(grant("gmail", "agent-mail"));
		expect(p.preview.warnings.join("")).toContain("个人账号");
	});

	test("revoke is not loosening", async () => {
		const t = await vaultEnv();
		t.put("fred");
		t.vault.store().grant("fred", "fred");
		const p = await t.propose(revoke("fred", "fred"));
		expect(p.preview.loosens).toEqual([]);
		await call(t, "config_apply", { proposal_id: p.proposal_id });
		expect(t.vault.store().meta("fred").connectors).toEqual([]);
	});

	test("nonsense grants are invalid_args", async () => {
		const t = await vaultEnv();
		t.put("fred");
		t.vault.store().grant("fred", "fred");
		for (const c of [
			grant("nope", "fred"),
			grant("fred", "fred"),
			revoke("fred", "yahoo"),
			grant("fred", "Not A Slug"),
		]) {
			const r = await codeOf(t.propose(c));
			expect(r?.[0], JSON.stringify(c)).toBe("invalid_args");
		}
	});

	test("a grant changed after proposing makes the proposal stale", async () => {
		const t = await vaultEnv();
		t.put("fred");
		t.put("sec");
		const p = await t.propose(grant("fred", "fred"));
		t.vault.store().grant("sec", "sec_edgar");
		const r = await codeOf(
			call(t, "config_apply", { proposal_id: p.proposal_id }),
		);
		expect(r?.[0]).toBe("failed");
		expect(r?.[2]).toContain("配置在提议之后被改过");
		expect(t.vault.store().meta("fred").connectors).toEqual([]);
	});

	test("locked: propose and apply say how to unlock; the proposal stays open", async () => {
		const t = await vaultEnv();
		t.put("fred");
		const p = await t.propose(grant("fred", "fred"));
		await t.vault.lock();
		const r = await codeOf(
			call(t, "config_apply", { proposal_id: p.proposal_id }),
		);
		expect(r?.[2]).toContain("houseview unlock");
		expect(t.state.getProposal(p.proposal_id)?.status).toBe("open");
		const q = await codeOf(t.propose(grant("fred", "fred")));
		expect(q?.[2]).toContain("houseview unlock");
	});
});

describe("config wiring", () => {
	test("limits.env_secrets turns the environment fallback off and on", async () => {
		const t = await vaultEnv();
		expect(t.vault.secrets.get("fred", "fred")).toBe("env-value-0123456789");
		const off = await t.propose({
			target: "limits",
			op: "set",
			values: { env_secrets: false },
		});
		await call(t, "config_apply", { proposal_id: off.proposal_id });
		expect(() => t.vault.secrets.get("fred", "fred")).toThrow(/fred/);
		await call(t, "config_undo");
		expect(t.vault.secrets.get("fred", "fred")).toBe("env-value-0123456789");
	});

	test("a config already saying env_secrets: false applies at connect", async () => {
		const t = setup({ files: { limits: "env_secrets: false\n" } });
		homes.push(t.home);
		t.svc.store.load();
		const vault = new VaultService({
			home: t.home,
			kdf: KDF_TEST,
			keychain: null,
			env: new FakeEnv({ fred: "env-value-0123456789" }),
		});
		const off = connectVaultConfig(t.svc, vault);
		closers.push(async () => {
			off();
			await vault.lock();
		});
		expect(() => vault.secrets.get("fred", "fred")).toThrow(/fred/);
	});

	test("changes.jsonl never holds vault plaintext", async () => {
		const t = await vaultEnv();
		t.put("telegram_bot");
		// A hand edit pastes the token into push.yaml (invalid, recorded raw).
		writeFileSync(
			join(t.home, "config", "push.yaml"),
			`channels:\n  telegram:\n    token: ${FAKE_SECRET}\n`,
		);
		t.svc.checkManualEdits();
		const ch = readChanges(t.home);
		expect(ch.at(-1)?.source).toBe("invalid_manual_edit");
		expect(JSON.stringify(ch)).toContain("[vault:telegram_bot]");
		// The hand-edited file itself is the user's; only the log is checked.
		writeFileSync(join(t.home, "config", "push.yaml"), "");
		expect(filesContaining(join(t.home, "config"), FAKE_SECRET)).toEqual([]);
	});

	test("token callers are refused every vault tool", async () => {
		const t = await vaultEnv();
		for (const name of [
			"vault_list",
			"vault_input_link",
			"vault_view_link",
			"vault_delete",
		]) {
			// Even a token whose scopes name the group gets nothing.
			const r = await codeOf(
				t.call(name, {}, ["vault"] as unknown as ["config"]),
			);
			expect(r?.slice(0, 2), name).toEqual(["forbidden", -32002]);
		}
	});
});
