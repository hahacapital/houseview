import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RPC_ERR } from "@houseview/protocol";
import { DateTime } from "luxon";
import { afterEach, beforeEach, expect, test } from "vitest";
import { RpcError, rpc } from "../src/daemon/client.js";
import { type Daemon, startDaemon } from "../src/daemon/server.js";
import type { DaemonServices } from "../src/daemon/services.js";
import { connectedVault } from "../src/vault/grants.js";
import type { Keychain } from "../src/vault/keychain.js";
import { VaultService } from "../src/vault/service.js";
import { VaultStore } from "../src/vault/store.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

let home: string;
const daemons: Daemon[] = [];
const clock = () => DateTime.utc();
const PASS = "hv-test-passphrase-42";

/** In-memory stand-in for the system keychain. */
class FakeKeychain implements Keychain {
	key: Buffer | null = null;
	get() {
		return this.key ? Buffer.from(this.key) : null;
	}
	set(k: Buffer) {
		this.key = Buffer.from(k);
	}
	clear() {
		this.key = null;
	}
}

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "hv-vd-"));
});
afterEach(async () => {
	for (const d of daemons.splice(0)) await d.close();
	for (const s of [FAKE_SECRET, PASS])
		expect(filesContaining(home, s)).toEqual([]);
	rmSync(home, { recursive: true, force: true });
});

async function start(keychain: Keychain | null = null): Promise<{
	d: Daemon;
	svc: () => VaultService;
}> {
	let vault: VaultService | undefined;
	const d = await startDaemon({
		home,
		clock,
		services: {
			vault: (s: DaemonServices) => {
				vault = new VaultService({
					home: s.runtime.home,
					clock,
					kdf: KDF_TEST,
					keychain,
				});
				return vault;
			},
			web: undefined,
		},
	});
	daemons.push(d);
	return { d, svc: () => vault as VaultService };
}

async function rpcErr(method: string, params: object): Promise<RpcError> {
	try {
		await rpc(home, method, params);
	} catch (e) {
		if (e instanceof RpcError) return e;
		throw e;
	}
	throw new Error(`${method} did not fail`);
}

test("not initialized, init, lock, wrong and right unlock", async () => {
	const { svc } = await start();
	expect(await rpc(home, "vault.status")).toEqual({
		initialized: false,
		locked: true,
		keychain: false,
	});
	expect(
		(await rpcErr("vault.unlock", { passphrase: PASS, remember: false })).code,
	).toBe(RPC_ERR.params);

	expect(
		await rpc(home, "vault.init", { passphrase: PASS, remember: false }),
	).toEqual({ initialized: true, locked: false, entries: 0, keychain: false });
	svc()
		.store()
		.put("fred", { kind: "connector_key" }, Buffer.from(FAKE_SECRET));

	expect(await rpc(home, "vault.lock", {})).toMatchObject({ locked: true });
	expect(() => svc().store()).toThrow(/houseview unlock/);

	const bad = await rpcErr("vault.unlock", {
		passphrase: "hv-wrong-passphrase-77",
		remember: false,
	});
	expect(bad.code).toBe(RPC_ERR.params);
	expect(bad.message).not.toContain("hv-wrong-passphrase-77");
	expect(await rpc(home, "vault.status")).toMatchObject({ locked: true });

	expect(
		await rpc(home, "vault.unlock", { passphrase: PASS, remember: false }),
	).toEqual({ initialized: true, locked: false, entries: 1, keychain: false });
	expect(svc().store().reveal("fred").toString()).toBe(FAKE_SECRET);

	const again = await rpcErr("vault.init", {
		passphrase: PASS,
		remember: false,
	});
	expect(again.code).toBe(RPC_ERR.params);
});

test("daemon.status reports the vault state", async () => {
	await start();
	expect(await rpc(home, "daemon.status")).toMatchObject({
		vault: { initialized: false, locked: true },
	});
});

test("parse errors never echo the passphrase", async () => {
	await start();
	const long = `${FAKE_SECRET}${"x".repeat(1100)}`;
	const e1 = await rpcErr("vault.unlock", {
		passphrase: long,
		remember: false,
	});
	expect(e1.code).toBe(RPC_ERR.params);
	expect(e1.message).not.toContain(FAKE_SECRET);
	const e2 = await rpcErr("vault.init", { passphrase: FAKE_SECRET });
	expect(e2.message).not.toContain(FAKE_SECRET);
});

test("any token on vault.* is -32002", async () => {
	await start();
	for (const m of [
		"vault.init",
		"vault.unlock",
		"vault.lock",
		"vault.status",
	]) {
		const e = await rpcErr(m, {
			passphrase: PASS,
			remember: false,
			token: "whatever",
		});
		expect(e.code, m).toBe(RPC_ERR.forbidden);
	}
});

test("remember stores the key; the next daemon start unlocks from the keychain", async () => {
	const kc = new FakeKeychain();
	const a = await start(kc);
	expect(
		await rpc(home, "vault.init", { passphrase: PASS, remember: true }),
	).toMatchObject({ locked: false, keychain: true });
	a.svc()
		.store()
		.put("fred", { kind: "connector_key" }, Buffer.from(FAKE_SECRET));
	expect(kc.key).not.toBeNull();
	await a.d.close();

	const b = await start(kc);
	expect(await rpc(home, "vault.status")).toMatchObject({
		locked: false,
		entries: 1,
	});
	expect(b.svc().store().reveal("fred").toString()).toBe(FAKE_SECRET);

	// lock --forget clears the keychain, so the next start stays locked.
	await rpc(home, "vault.lock", { forget: true });
	expect(kc.key).toBeNull();
	await b.d.close();
	await start(kc);
	expect(await rpc(home, "vault.status")).toMatchObject({ locked: true });
});

test("a stale keychain key is dropped and the vault stays locked", async () => {
	const kc = new FakeKeychain();
	kc.key = Buffer.alloc(32, 9);
	(
		await VaultStore.create(
			join(home, "vault", "vault.bin"),
			Buffer.from(PASS),
			{
				kdf: KDF_TEST,
			},
		)
	).lock();
	await start(kc);
	expect(await rpc(home, "vault.status")).toMatchObject({ locked: true });
	expect(kc.key).toBeNull();
});

test("a throwing keychain counts as no keychain", async () => {
	const broken: Keychain = {
		get() {
			throw new Error("dbus down");
		},
		set() {
			throw new Error("dbus down");
		},
		clear() {
			throw new Error("dbus down");
		},
	};
	await start(broken);
	expect(
		await rpc(home, "vault.init", { passphrase: PASS, remember: true }),
	).toMatchObject({ locked: false });
});

test("whenUnlocked resolves after unlock, at once when already unlocked", async () => {
	const { svc } = await start();
	await rpc(home, "vault.init", { passphrase: PASS, remember: false });
	await rpc(home, "vault.lock", {});
	let done = false;
	const p = svc()
		.whenUnlocked()
		.then(() => {
			done = true;
		});
	await new Promise((r) => setTimeout(r, 20));
	expect(done).toBe(false);
	await rpc(home, "vault.unlock", { passphrase: PASS, remember: false });
	await p;
	expect(done).toBe(true);
	await svc().whenUnlocked();
});

test("without a vault module, vault.status says so", async () => {
	const d = await startDaemon({
		home,
		clock,
		services: { vault: undefined, web: undefined },
	});
	daemons.push(d);
	const e = await rpcErr("vault.status", {});
	expect(e.code).toBe(RPC_ERR.toolFailed);
	expect(await rpc(home, "daemon.status")).not.toHaveProperty("vault");
});

test("vault tools and grants run in the daemon", async () => {
	const d = await startDaemon({
		home,
		clock,
		services: {
			vault: (s: DaemonServices) =>
				connectedVault(
					new VaultService({
						home: s.runtime.home,
						clock,
						kdf: KDF_TEST,
						keychain: null,
					}),
					s.config,
				),
		},
	});
	daemons.push(d);
	await rpc(home, "vault.init", { passphrase: PASS, remember: false });
	const call = (name: string, args: object) =>
		rpc(home, "tools.call", { name, arguments: args }) as Promise<
			Record<string, unknown>
		>;
	const link = await call("vault_input_link", {
		name: "fred",
		kind: "connector_key",
		for_connector: "fred",
	});
	expect(link.result).toMatchObject({ replacing: false });
	// The entry is not saved yet: the grant target is wired and checks it.
	const e = await rpcErr("tools.call", {
		name: "config_propose",
		arguments: {
			change: { target: "vault_grant", entry: "fred", connector: "fred" },
		},
	});
	expect(e.code).toBe(RPC_ERR.params);
	expect(e.message).toContain("vault_input_link");
	expect((await call("vault_list", {})).result).toMatchObject({
		locked: false,
		entries: [],
	});
});
