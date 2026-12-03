import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach, beforeEach, expect, test } from "vitest";
import { RpcError, rpc } from "../src/daemon/client.js";
import { type Daemon, startDaemon } from "../src/daemon/server.js";
import { Redactor, redactText } from "../src/vault/redact.js";
import { VaultService } from "../src/vault/service.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

let home: string;
let vault: VaultService;
const clock = () => DateTime.utc();
const daemons: Daemon[] = [];

beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "hv-red-"));
	vault = new VaultService({ home, clock, kdf: KDF_TEST, keychain: null });
	await vault.init(Buffer.from("hv-test-passphrase-42"), false);
});
afterEach(async () => {
	for (const d of daemons.splice(0)) await d.close();
	await vault.lock();
	expect(filesContaining(home, FAKE_SECRET)).toEqual([]);
	rmSync(home, { recursive: true, force: true });
});

const put = (name: string, secret: string) =>
	vault.store().put(name, { kind: "connector_key" }, Buffer.from(secret));

test("plaintext, base64 and URL-encoded forms are replaced", () => {
	put("fred", FAKE_SECRET);
	put("weird", "p@ss w/rd+&=?#ünï");
	const r = new Redactor(vault);
	const b64 = Buffer.from(FAKE_SECRET).toString("base64");
	const b64url = Buffer.from("p@ss w/rd+&=?#ünï").toString("base64url");
	expect(r.redact(`key=${FAKE_SECRET}&x=1`)).toBe("key=[vault:fred]&x=1");
	expect(r.redact(`Basic ${b64}`)).toBe("Basic [vault:fred]");
	expect(r.redact(`u=${encodeURIComponent("p@ss w/rd+&=?#ünï")}`)).toBe(
		"u=[vault:weird]",
	);
	expect(
		r.redact(
			`f=${encodeURIComponent("p@ss w/rd+&=?#ünï").replace(/%20/g, "+")}`,
		),
	).toBe("f=[vault:weird]");
	expect(r.redact(`t=${b64url}`)).toBe("t=[vault:weird]");
});

test("secrets shorter than 8 characters are left alone", () => {
	put("pin", "1234567");
	expect(new Redactor(vault).redact("pin 1234567")).toBe("pin 1234567");
});

test("when one secret is a prefix of another, the longer one wins", () => {
	put("short", "abcdefgh12");
	put("long", "abcdefgh12345678");
	const r = new Redactor(vault);
	expect(r.redact("x abcdefgh12345678 y abcdefgh12 z")).toBe(
		"x [vault:long] y [vault:short] z",
	);
});

test("the table follows puts, deletes and lock", async () => {
	const r = new Redactor(vault);
	expect(r.redact(FAKE_SECRET)).toBe(FAKE_SECRET);
	put("fred", FAKE_SECRET);
	expect(r.redact(FAKE_SECRET)).toBe("[vault:fred]");
	vault.store().delete("fred");
	expect(r.redact(FAKE_SECRET)).toBe(FAKE_SECRET);
	put("fred", FAKE_SECRET);
	await vault.lock();
	// Locked: nothing can hand out plaintext, so there is nothing to replace.
	expect(r.redact("plain text")).toBe("plain text");
});

test("redactJson walks values and keys, leaving other types alone", () => {
	put("fred", FAKE_SECRET);
	const r = new Redactor(vault);
	const out = r.redactJson({
		a: [`x${FAKE_SECRET}`, 1, null, true],
		[FAKE_SECRET]: { deep: FAKE_SECRET },
	});
	expect(out).toEqual({
		a: ["x[vault:fred]", 1, null, true],
		"[vault:fred]": { deep: "[vault:fred]" },
	});
	expect(JSON.stringify(out)).not.toContain(FAKE_SECRET);
});

test("redactText without a vault module is the identity", () => {
	expect(redactText({}, "anything")).toBe("anything");
});

test("RPC errors and results that echo a secret come back redacted", async () => {
	put("fred", FAKE_SECRET);
	const d = await startDaemon({
		home,
		clock,
		services: { vault, web: undefined },
	});
	daemons.push(d);
	// A failing ref resolution echoes its input, like a connector error echoing a URL.
	try {
		await rpc(home, "ref.resolve", {
			ref: `pos:acct:2026-12-01:AAPL:${FAKE_SECRET}`,
		});
		throw new Error("should fail");
	} catch (e) {
		expect(e).toBeInstanceOf(RpcError);
		expect((e as RpcError).message).toContain("[vault:fred]");
		expect((e as RpcError).message).not.toContain(FAKE_SECRET);
	}
	const r: unknown = await rpc(home, "tools.call", {
		name: "series_query",
		arguments: { ids: [`https://x/?k=${FAKE_SECRET}`] },
	}).catch((e: Error) => e.message);
	expect(JSON.stringify(r)).not.toContain(FAKE_SECRET);
});
