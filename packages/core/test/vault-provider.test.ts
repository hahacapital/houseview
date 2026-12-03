import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach, beforeEach, expect, test } from "vitest";
import { EnvSecretProvider, MissingSecret } from "../src/secrets.js";
import {
	VaultNotAuthorized,
	VaultSecretProvider,
} from "../src/vault/provider.js";
import { VaultService } from "../src/vault/service.js";
import { VaultLocked, VaultStore } from "../src/vault/store.js";
import { readUsage } from "../src/vault/usage.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

let home: string;
let vault: VaultService;
const PASS = "hv-test-passphrase-42";
let now = DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });
const clock = () => now;
const envKey = "HV_TEST_FRED_KEY";

beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "hv-prov-"));
	now = DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });
	vault = new VaultService({ home, clock, kdf: KDF_TEST, keychain: null });
	await vault.init(Buffer.from(PASS), false);
});
afterEach(async () => {
	delete process.env[envKey];
	await vault.lock();
	expect(filesContaining(home, FAKE_SECRET)).toEqual([]);
	rmSync(home, { recursive: true, force: true });
});

const env = () => new EnvSecretProvider({ fred: envKey, telegram_bot: envKey });

test("an entry granted to fred goes to fred only", () => {
	vault
		.store()
		.put(
			"fred",
			{ kind: "connector_key", connectors: ["fred"] },
			Buffer.from(FAKE_SECRET),
		);
	const p = new VaultSecretProvider(vault, env(), home);
	expect(p.get("fred", "fred")).toBe(FAKE_SECRET);
	expect(() => p.get("fred", "yahoo")).toThrow(VaultNotAuthorized);
	expect(readUsage(home)).toEqual([
		{ at: "2026-12-03T10:00:00Z", name: "fred", caller: "fred", action: "get" },
	]);
});

test("a personal login goes to no connector, even with the env fallback", () => {
	process.env[envKey] = "env-value-123456";
	vault.store().put("gmail", { kind: "login" }, Buffer.from(FAKE_SECRET));
	const p = new VaultSecretProvider(vault, env(), home);
	for (const c of ["fred", "telegram", "gmail", "registry"])
		expect(() => p.get("gmail", c)).toThrow(VaultNotAuthorized);
	// Unauthorized reads as missing to callers that skip a connector without its key.
	expect(() => p.get("gmail", "fred")).toThrow(MissingSecret);
});

test("not in the vault: environment fallback, logged as caller(env)", () => {
	process.env[envKey] = "env-value-123456";
	const p = new VaultSecretProvider(vault, env(), home);
	expect(p.get("fred", "fred")).toBe("env-value-123456");
	expect(readUsage(home)).toEqual([
		{
			at: "2026-12-03T10:00:00Z",
			name: "fred",
			caller: "fred(env)",
			action: "get",
		},
	]);
	p.setEnv(null); // limits.env_secrets: false
	expect(() => p.get("fred", "fred")).toThrow(MissingSecret);
});

test("no vault file at all: the environment still works", async () => {
	const bare = mkdtempSync(join(tmpdir(), "hv-prov-bare-"));
	try {
		process.env[envKey] = "env-value-123456";
		const v = new VaultService({ home: bare, clock, keychain: null });
		const p = new VaultSecretProvider(v, env(), bare);
		expect(p.get("fred", "fred")).toBe("env-value-123456");
		expect(() =>
			new VaultSecretProvider(v, null, bare).get("fred", "fred"),
		).toThrow(MissingSecret);
	} finally {
		rmSync(bare, { recursive: true, force: true });
	}
});

test("locked: VaultLocked, so the job can wait for unlock", async () => {
	process.env[envKey] = "env-value-123456";
	await vault.lock();
	const p = new VaultSecretProvider(vault, env(), home);
	expect(() => p.get("fred", "fred")).toThrow(VaultLocked);
});

test("last_used_at is batched into one write", async () => {
	vault
		.store()
		.put(
			"fred",
			{ kind: "connector_key", connectors: ["fred"] },
			Buffer.from(FAKE_SECRET),
		);
	const p = new VaultSecretProvider(vault, null, home);
	p.get("fred", "fred");
	now = now.plus({ seconds: 30 });
	p.get("fred", "fred");
	expect(vault.store().meta("fred").last_used_at).toBeUndefined();
	vault.flushUsage();
	expect(vault.store().meta("fred").last_used_at).toBe("2026-12-03T10:00:30Z");
	// Flushed on lock too: the next unlock sees it on disk.
	now = now.plus({ seconds: 30 });
	p.get("fred", "fred");
	await vault.lock();
	const w = await VaultStore.open(vault.path).unlock(Buffer.from(PASS));
	expect(w.meta("fred").last_used_at).toBe("2026-12-03T10:01:00Z");
	w.lock();
	await vault.unlock(Buffer.from(PASS), false);
});

test("the service exposes one provider, wired to the environment by default", () => {
	vault
		.store()
		.put(
			"telegram_bot",
			{ kind: "connector_key", connectors: ["telegram"] },
			Buffer.from(FAKE_SECRET),
		);
	expect(vault.secrets.get("telegram_bot", "telegram")).toBe(FAKE_SECRET);
});
