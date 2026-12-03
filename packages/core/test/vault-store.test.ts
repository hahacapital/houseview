import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach, beforeEach, expect, test } from "vitest";
import { atomicWrite0600 } from "../src/vault/file.js";
import {
	VaultBadPassphrase,
	VaultCorrupt,
	VaultEntryNotFound,
	VaultExists,
	VaultLocked,
	VaultNotInitialized,
	VaultStore,
} from "../src/vault/store.js";
import { appendUsage, readUsage } from "../src/vault/usage.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

let home: string;
let path: string;
const pass = () => Buffer.from("correct horse battery staple");
const clock = () => DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });
const opts = { kdf: KDF_TEST, clock };

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "hv-vault-"));
	path = join(home, "vault", "vault.bin");
});

afterEach(() => {
	expect(filesContaining(home, FAKE_SECRET)).toEqual([]);
	rmSync(home, { recursive: true, force: true });
});

async function fresh(): Promise<VaultStore> {
	const v = await VaultStore.create(path, pass(), opts);
	v.put(
		"gmail",
		{ kind: "login", url: "https://mail.google.com", username: "someone-xyz" },
		Buffer.from(FAKE_SECRET),
	);
	return v;
}

test("round trip: create, put, lock, reopen with the passphrase", async () => {
	const v = await fresh();
	v.put(
		"fred",
		{ kind: "connector_key", connectors: ["fred"] },
		Buffer.from("fred-key-abcdef"),
	);
	v.lock();
	expect(() => v.list()).toThrow(VaultLocked);
	expect(() => v.reveal("gmail")).toThrow(VaultLocked);

	const w = await VaultStore.open(path, opts).unlock(pass());
	expect(w.list().map((e) => e.name)).toEqual(["fred", "gmail"]);
	expect(w.meta("gmail")).toMatchObject({
		kind: "login",
		url: "https://mail.google.com",
		username: "someone-xyz",
		connectors: [],
		created_at: "2026-12-03T10:00:00Z",
		updated_at: "2026-12-03T10:00:00Z",
	});
	expect(w.meta("fred").connectors).toEqual(["fred"]);
	expect(w.reveal("gmail").toString()).toBe(FAKE_SECRET);
	expect(w.reveal("fred").toString()).toBe("fred-key-abcdef");
	w.lock();
});

test("wrong passphrase is VaultBadPassphrase", async () => {
	(await fresh()).lock();
	await expect(
		VaultStore.open(path, opts).unlock(Buffer.from("wrong")),
	).rejects.toThrow(VaultBadPassphrase);
	expect(await VaultStore.open(path, opts).verify(Buffer.from("wrong"))).toBe(
		false,
	);
	expect(await VaultStore.open(path, opts).verify(pass())).toBe(true);
});

function header(): { line: string; rest: Buffer } {
	const b = readFileSync(path);
	const nl = b.indexOf(0x0a);
	return { line: b.subarray(0, nl).toString(), rest: b.subarray(nl) };
}

test("the header is authenticated: a changed ops or spacing fails to decrypt", async () => {
	(await fresh()).lock();
	const orig = readFileSync(path);
	const { line, rest } = header();
	const h = JSON.parse(line) as { kdf: { ops: number } };
	h.kdf.ops += 1;
	writeFileSync(path, Buffer.concat([Buffer.from(JSON.stringify(h)), rest]));
	await expect(VaultStore.open(path, opts).unlock(pass())).rejects.toThrow(
		VaultBadPassphrase,
	);
	// Same values, different bytes: only the additional data catches this.
	writeFileSync(
		path,
		Buffer.concat([Buffer.from(line.replace('{"v":1,', '{"v":1 ,')), rest]),
	);
	await expect(VaultStore.open(path, opts).unlock(pass())).rejects.toThrow(
		VaultBadPassphrase,
	);
	writeFileSync(path, orig);
	await VaultStore.open(path, opts).unlock(pass());
});

test("a flipped ciphertext byte fails to decrypt", async () => {
	(await fresh()).lock();
	const b = readFileSync(path);
	b[b.length - 5] = (b[b.length - 5] ?? 0) ^ 1;
	writeFileSync(path, b);
	await expect(VaultStore.open(path, opts).unlock(pass())).rejects.toThrow(
		VaultBadPassphrase,
	);
});

test("a malformed header is VaultCorrupt; a missing file VaultNotInitialized", async () => {
	expect(() => VaultStore.open(path, opts)).toThrow(VaultNotInitialized);
	(await fresh()).lock();
	const { rest } = header();
	writeFileSync(path, Buffer.concat([Buffer.from('{"v":2}'), rest]));
	await expect(VaultStore.open(path, opts).unlock(pass())).rejects.toThrow(
		VaultCorrupt,
	);
});

test("create refuses an existing file", async () => {
	(await fresh()).lock();
	await expect(VaultStore.create(path, pass(), opts)).rejects.toThrow(
		VaultExists,
	);
});

test("file is 0600 and holds no plaintext, entry name or username", async () => {
	const v = await fresh();
	v.lock();
	expect(statSync(path).mode & 0o777).toBe(0o600);
	const b = readFileSync(path);
	for (const s of [FAKE_SECRET, "gmail", "someone-xyz", "mail.google"])
		expect(b.includes(Buffer.from(s))).toBe(false);
});

test("delete, then reveal is VaultEntryNotFound (also after reopening)", async () => {
	const v = await fresh();
	v.delete("gmail");
	expect(() => v.reveal("gmail")).toThrow(VaultEntryNotFound);
	expect(() => v.delete("gmail")).toThrow(VaultEntryNotFound);
	v.lock();
	const w = await VaultStore.open(path, opts).unlock(pass());
	expect(() => w.reveal("gmail")).toThrow(VaultEntryNotFound);
	w.lock();
});

test("grant and revoke connectors", async () => {
	const v = await fresh();
	v.grant("gmail", "telegram");
	v.grant("gmail", "telegram");
	expect(v.meta("gmail").connectors).toEqual(["telegram"]);
	v.revoke("gmail", "telegram");
	expect(v.meta("gmail").connectors).toEqual([]);
	expect(() => v.grant("nope", "x")).toThrow(VaultEntryNotFound);
	v.lock();
});

test("replacing keeps created_at; every write uses a new nonce", async () => {
	const v = await fresh();
	const n1 = JSON.parse(header().line).nonce;
	const later = DateTime.fromISO("2026-12-04T10:00:00Z", { zone: "utc" });
	const v2 = await VaultStore.open(path, {
		...opts,
		clock: () => later,
	}).unlock(pass());
	v.lock();
	v2.put("gmail", { kind: "login" }, Buffer.from("another-password-1"));
	expect(JSON.parse(header().line).nonce).not.toBe(n1);
	expect(v2.meta("gmail")).toMatchObject({
		created_at: "2026-12-03T10:00:00Z",
		updated_at: "2026-12-04T10:00:00Z",
	});
	v2.lock();
});

test("a failed write leaves the old file and the in-memory state", async () => {
	let calls = 0;
	const v = await VaultStore.create(path, pass(), {
		...opts,
		write: (p, data) => {
			if (calls++ > 0) throw new Error("disk full");
			atomicWrite0600(p, data);
		},
	});
	expect(() =>
		v.put("gmail", { kind: "login" }, Buffer.from(FAKE_SECRET)),
	).toThrow("disk full");
	expect(v.list()).toEqual([]);
	v.lock();
	const w = await VaultStore.open(path, opts).unlock(pass());
	expect(w.list()).toEqual([]);
	w.lock();
});

test("unlockWithKey uses the exported key; a wrong key fails", async () => {
	const v = await fresh();
	const key = v.exportKey();
	v.lock();
	const w = VaultStore.open(path, opts).unlockWithKey(key);
	expect(w.reveal("gmail").toString()).toBe(FAKE_SECRET);
	w.lock();
	expect(() =>
		VaultStore.open(path, opts).unlockWithKey(Buffer.alloc(32, 7)),
	).toThrow(VaultBadPassphrase);
});

test("touch updates last_used_at in one write", async () => {
	const v = await fresh();
	v.touch(
		new Map([
			["gmail", "2026-12-03T11:00:00Z"],
			["gone", "2026-12-03T11:00:00Z"],
		]),
	);
	expect(v.meta("gmail").last_used_at).toBe("2026-12-03T11:00:00Z");
	v.lock();
});

test("usage.jsonl records actions without plaintext", async () => {
	(await fresh()).lock();
	appendUsage(home, {
		at: "2026-12-03T10:00:00Z",
		name: "gmail",
		caller: "page",
		action: "view",
	});
	expect(readUsage(home)).toEqual([
		{
			at: "2026-12-03T10:00:00Z",
			name: "gmail",
			caller: "page",
			action: "view",
		},
	]);
	expect(existsSync(join(home, "vault", "usage.jsonl"))).toBe(true);
	expect(statSync(join(home, "vault", "usage.jsonl")).mode & 0o777).toBe(0o600);
});
