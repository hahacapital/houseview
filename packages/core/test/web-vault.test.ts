import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach, beforeEach, expect, test } from "vitest";
import { VaultService } from "../src/vault/service.js";
import { readUsage } from "../src/vault/usage.js";
import { WebServer } from "../src/web/server.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

const PASS = "hv-test-passphrase-42";
let home: string;
let vault: VaultService;
let web: WebServer;
let nowMs = Date.parse("2026-12-03T10:00:00Z");
const clock = () => DateTime.fromMillis(nowMs, { zone: "utc" });

beforeEach(async () => {
	home = mkdtempSync(join(tmpdir(), "hv-web-"));
	nowMs = Date.parse("2026-12-03T10:00:00Z");
	vault = new VaultService({ home, clock, kdf: KDF_TEST, keychain: null });
	await vault.init(Buffer.from(PASS), false);
	web = new WebServer({ vault, home, now: () => nowMs, clock });
});
afterEach(async () => {
	await web.close();
	await vault.lock();
	for (const s of [FAKE_SECRET, PASS])
		expect(filesContaining(home, s)).toEqual([]);
	rmSync(home, { recursive: true, force: true });
});

interface Res {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: string;
}

/** Raw HTTP so the test controls Host and Origin exactly. */
function req(
	url: string,
	o: {
		method?: string;
		body?: unknown;
		host?: string | null;
		origin?: string | null;
		contentType?: string;
	} = {},
): Promise<Res> {
	const u = new URL(url);
	const headers: Record<string, string> = {};
	const host = o.host === undefined ? u.host : o.host;
	if (host !== null) headers.host = host;
	const method = o.method ?? (o.body === undefined ? "GET" : "POST");
	if (method === "POST") {
		const origin = o.origin === undefined ? u.origin : o.origin;
		if (origin !== null) headers.origin = origin;
		headers["content-type"] = o.contentType ?? "application/json";
	}
	const data = o.body === undefined ? undefined : JSON.stringify(o.body);
	return new Promise((resolve, reject) => {
		const r = http.request(
			{
				host: u.hostname,
				port: u.port,
				path: u.pathname,
				method,
				headers,
				setHost: false,
			},
			(res) => {
				let body = "";
				res.setEncoding("utf8");
				res.on("data", (c) => {
					body += c;
				});
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
				);
			},
		);
		r.on("error", reject);
		if (data !== undefined) r.write(data);
		r.end();
	});
}

test("input page: GET shows the form, POST saves once, then 410", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	expect(link.url).toMatch(
		/^http:\/\/127\.0\.0\.1:\d+\/input\/[A-Za-z0-9_-]{43}$/,
	);
	expect(link.expires_at).toBe("2026-12-03T10:05:00Z");
	expect(link.ssh_hint).toMatch(/^ssh -L (\d+):127\.0\.0\.1:\1 \S+@\S+$/);

	const page = await req(link.url);
	expect(page.status).toBe(200);
	expect(page.headers["content-type"]).toContain("text/html");
	expect(page.body).toContain("fred");
	expect(page.body).toContain('src="/app.js"');

	const save = await req(link.url, { body: { secret: FAKE_SECRET } });
	expect(save.status, save.body).toBe(200);
	expect(save.body).not.toContain(FAKE_SECRET);
	expect(vault.store().reveal("fred").toString()).toBe(FAKE_SECRET);
	expect(vault.store().meta("fred")).toMatchObject({
		kind: "connector_key",
		connectors: [],
	});

	expect(
		(await req(link.url, { body: { secret: "another-secret-1" } })).status,
	).toBe(410);
	expect((await req(link.url)).status).toBe(410);
	expect(readUsage(home)).toEqual([
		{ at: "2026-12-03T10:00:00Z", name: "fred", caller: "page", action: "put" },
	]);
});

test("expired links are 410; unknown ones 404", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	nowMs += 5 * 60_000 + 1;
	expect((await req(link.url)).status).toBe(410);
	expect((await req(link.url, { body: { secret: FAKE_SECRET } })).status).toBe(
		410,
	);
	expect(vault.store().has("fred")).toBe(false);
	const port = new URL(link.url).port;
	expect(
		(await req(`http://127.0.0.1:${port}/input/${"A".repeat(43)}`)).status,
	).toBe(404);
});

test("wrong Host or missing / foreign Origin is 403 (DNS rebinding, CSRF)", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	const port = new URL(link.url).port;
	expect((await req(link.url, { host: "evil.example" })).status).toBe(403);
	expect((await req(link.url, { host: `localhost:${port}` })).status).toBe(403);
	// No Host at all: Node's HTTP/1.1 parser already refuses it (400).
	expect([400, 403]).toContain((await req(link.url, { host: null })).status);
	expect(
		(
			await req(`http://127.0.0.1:${port}/app.js`, {
				host: `evil.example:${port}`,
			})
		).status,
	).toBe(403);
	for (const origin of [
		null,
		"null",
		"http://evil.example",
		`http://localhost:${port}`,
	])
		expect(
			(await req(link.url, { body: { secret: FAKE_SECRET }, origin })).status,
		).toBe(403);
	expect(
		(
			await req(link.url, {
				body: { secret: FAKE_SECRET },
				host: "evil.example",
			})
		).status,
	).toBe(403);
	// A form-encoded (CORS-simple) post is refused too.
	expect(
		(
			await req(link.url, {
				body: { secret: FAKE_SECRET },
				contentType: "application/x-www-form-urlencoded",
			})
		).status,
	).toBe(415);
	expect(vault.store().has("fred")).toBe(false);
	// None of that used the link up.
	expect((await req(link.url, { body: { secret: FAKE_SECRET } })).status).toBe(
		200,
	);
});

test("security headers on every response", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	const port = new URL(link.url).port;
	for (const r of [
		await req(link.url),
		await req(`http://127.0.0.1:${port}/app.js`),
		await req(link.url, { host: "evil.example" }),
	]) {
		expect(r.headers["content-security-policy"]).toBe(
			"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
		);
		expect(r.headers["cache-control"]).toBe("no-store");
		expect(r.headers["referrer-policy"]).toBe("no-referrer");
		expect(r.headers["x-content-type-options"]).toBe("nosniff");
	}
});

test("authorization checkbox: unticked leaves connectors empty, ticked grants for_connector", async () => {
	const a = await web.createLink("input", {
		name: "tg_a",
		kind: "connector_key",
		for_connector: "telegram",
	});
	expect((await req(a.url)).body).toContain("允许 telegram 使用");
	await req(a.url, { body: { secret: FAKE_SECRET } });
	expect(vault.store().meta("tg_a").connectors).toEqual([]);

	const b = await web.createLink("input", {
		name: "tg_b",
		kind: "connector_key",
		for_connector: "telegram",
	});
	await req(b.url, {
		body: { secret: FAKE_SECRET, grant: true, passphrase: PASS },
	});
	expect(vault.store().meta("tg_b").connectors).toEqual(["telegram"]);

	// Without for_connector a grant flag in the body does nothing.
	const c = await web.createLink("input", {
		name: "tg_c",
		kind: "connector_key",
	});
	await req(c.url, { body: { secret: FAKE_SECRET, grant: true } });
	expect(vault.store().meta("tg_c").connectors).toEqual([]);
});

test("login fields; replacing keeps username and grants unless given", async () => {
	const a = await web.createLink("input", {
		name: "gmail",
		kind: "login",
		url: "https://mail.google.com",
	});
	const page = (await req(a.url)).body;
	for (const f of ['name="url"', 'name="username"', 'name="secret"'])
		expect(page).toContain(f);
	await req(a.url, {
		body: {
			secret: FAKE_SECRET,
			url: "https://mail.google.com",
			username: "someone-xyz",
		},
	});
	vault.store().grant("gmail", "x");
	const b = await web.createLink("input", { name: "gmail", kind: "login" });
	const again = (await req(b.url)).body;
	expect(again).toContain("替换");
	// The username is not shown back on a page anyone holding the link can GET.
	expect(again).not.toContain("someone-xyz");
	await req(b.url, {
		body: { secret: "replacement-pass-1", passphrase: PASS },
	});
	expect(vault.store().meta("gmail")).toMatchObject({
		username: "someone-xyz",
		url: "https://mail.google.com",
		connectors: ["x"],
	});
});

test("replacing or granting needs the passphrase; 3 wrong tries kill the link", async () => {
	const a = await web.createLink("input", {
		name: "tg",
		kind: "connector_key",
		for_connector: "telegram",
	});
	const page = (await req(a.url)).body;
	expect(page).toContain('name="passphrase"');
	expect(page).not.toMatch(/name="passphrase"[^>]*required/);
	// Ticking the grant box on a new entry: no passphrase is 401, link stays.
	expect(
		(await req(a.url, { body: { secret: FAKE_SECRET, grant: true } })).status,
	).toBe(401);
	expect(vault.store().has("tg")).toBe(false);
	expect(
		(
			await req(a.url, {
				body: { secret: FAKE_SECRET, grant: true, passphrase: PASS },
			})
		).status,
	).toBe(200);
	expect(vault.store().meta("tg").connectors).toEqual(["telegram"]);

	// Replacing: the field is required; wrong passphrases leave the old secret.
	const b = await web.createLink("input", {
		name: "tg",
		kind: "connector_key",
	});
	expect((await req(b.url)).body).toMatch(/name="passphrase"[^>]*required/);
	expect((await req(b.url, { body: { secret: "new-1" } })).status).toBe(401);
	for (const n of [1, 2, 3]) {
		const r = await req(b.url, {
			body: { secret: "new-1", passphrase: `wrong-${n}` },
		});
		expect(r.status).toBe(401);
		expect(r.body).toContain(n < 3 ? "口令不对" : "已作废");
	}
	const dead = await req(b.url, {
		body: { secret: "new-1", passphrase: PASS },
	});
	expect(dead.status).toBe(410);
	expect(vault.secrets.get("tg", "telegram")).toBe(FAKE_SECRET);

	// A brand-new entry without a grant needs no passphrase.
	const c = await web.createLink("input", { name: "fresh", kind: "note" });
	expect((await req(c.url)).body).not.toContain('name="passphrase"');
	expect((await req(c.url, { body: { secret: FAKE_SECRET } })).status).toBe(
		200,
	);
});

test("bad bodies are 400 and keep the link", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	expect((await req(link.url, { body: {} })).status).toBe(400);
	expect((await req(link.url, { body: { secret: "" } })).status).toBe(400);
	expect((await req(link.url, { body: { secret: 5 } })).status).toBe(400);
	expect((await req(link.url, { body: { secret: FAKE_SECRET } })).status).toBe(
		200,
	);
});

test("locked vault: input is 423 and the link survives the unlock", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	await vault.lock();
	expect((await req(link.url, { body: { secret: FAKE_SECRET } })).status).toBe(
		423,
	);
	await vault.unlock(Buffer.from(PASS), false);
	expect((await req(link.url, { body: { secret: FAKE_SECRET } })).status).toBe(
		200,
	);
});

test("view page: passphrase required, 3 wrong tries kill the link", async () => {
	vault
		.store()
		.put(
			"gmail",
			{ kind: "login", username: "someone-xyz" },
			Buffer.from(FAKE_SECRET),
		);
	const link = await web.createLink("view", { name: "gmail" });
	const page = await req(link.url);
	expect(page.status).toBe(200);
	expect(page.body).not.toContain(FAKE_SECRET);
	expect(page.body).toContain('type="password"');

	expect((await req(link.url, { body: {} })).status).toBe(401);
	for (let i = 0; i < 2; i++)
		expect(
			(await req(link.url, { body: { passphrase: "wrong-pass-1" } })).status,
		).toBe(401);
	const third = await req(link.url, { body: { passphrase: "wrong-pass-1" } });
	expect(third.status).toBe(401);
	expect((await req(link.url, { body: { passphrase: PASS } })).status).toBe(
		410,
	);
});

test("view page: the right passphrase shows plaintext once; copy is logged once", async () => {
	vault.store().put(
		"gmail",
		{
			kind: "login",
			username: "someone-xyz",
			url: "https://mail.google.com",
		},
		Buffer.from(FAKE_SECRET),
	);
	const link = await web.createLink("view", { name: "gmail" });
	const ok = await req(link.url, { body: { passphrase: PASS } });
	expect(ok.status).toBe(200);
	expect(ok.headers["cache-control"]).toBe("no-store");
	const body = JSON.parse(ok.body) as {
		secret: string;
		username: string;
		copy_token: string;
		hide_after_s: number;
	};
	expect(body).toMatchObject({
		secret: FAKE_SECRET,
		username: "someone-xyz",
		hide_after_s: 30,
	});
	expect((await req(link.url, { body: { passphrase: PASS } })).status).toBe(
		410,
	);

	const copyUrl = `${link.url}/copy`;
	expect((await req(copyUrl, { body: { copy_token: "nope" } })).status).toBe(
		403,
	);
	expect(
		(await req(copyUrl, { body: { copy_token: body.copy_token } })).status,
	).toBe(204);
	expect(
		(await req(copyUrl, { body: { copy_token: body.copy_token } })).status,
	).toBe(410);
	expect(readUsage(home).map((u) => [u.name, u.caller, u.action])).toEqual([
		["gmail", "page", "view"],
		["gmail", "page", "copy"],
	]);
});

test("view works while the daemon's vault is locked, and leaves it locked", async () => {
	vault.store().put("gmail", { kind: "login" }, Buffer.from(FAKE_SECRET));
	const link = await web.createLink("view", { name: "gmail" });
	await vault.lock();
	const ok = await req(link.url, { body: { passphrase: PASS } });
	expect(JSON.parse(ok.body).secret).toBe(FAKE_SECRET);
	expect(vault.locked).toBe(true);
	await vault.unlock(Buffer.from(PASS), false);
});

test("view of a missing entry is 404 after the passphrase", async () => {
	const link = await web.createLink("view", { name: "nothing" });
	expect((await req(link.url, { body: { passphrase: PASS } })).status).toBe(
		404,
	);
});

test("the server stops after the idle period and restarts on a new link", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	const port1 = web.port;
	expect(port1).not.toBeNull();
	nowMs += 5 * 60_000 + 1; // link expired
	nowMs += 10 * 60_000 + 1; // and idle long enough
	await web.checkIdle();
	expect(web.port).toBeNull();
	await expect(req(link.url)).rejects.toThrow();
	const again = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	expect((await req(again.url)).status).toBe(200);
});

test("static assets: app.js generates passwords with getRandomValues", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	const js = await req(`${new URL(link.url).origin}/app.js`);
	expect(js.status).toBe(200);
	expect(js.headers["content-type"]).toContain("javascript");
	expect(js.body).toContain("crypto.getRandomValues");
	expect(js.body).toContain('referrerPolicy: "same-origin"');
	const css = await req(`${new URL(link.url).origin}/app.css`);
	expect(css.status).toBe(200);
});

test("concurrent posts on one input link: exactly one saves", async () => {
	const link = await web.createLink("input", {
		name: "fred",
		kind: "connector_key",
	});
	const rs = await Promise.all(
		Array.from({ length: 8 }, (_, i) =>
			req(link.url, { body: { secret: `${FAKE_SECRET}-${i}` } }),
		),
	);
	expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
	expect(rs.filter((r) => r.status === 410)).toHaveLength(7);
});

test("concurrent passphrase guesses on one view link are not run in parallel", async () => {
	vault.store().put("gmail", { kind: "login" }, Buffer.from(FAKE_SECRET));
	const link = await web.createLink("view", { name: "gmail" });
	const rs = await Promise.all(
		Array.from({ length: 6 }, () =>
			req(link.url, { body: { passphrase: "wrong-pass-1" } }),
		),
	);
	// At most MAX_FAILURES guesses are ever checked; the rest are refused.
	expect(rs.filter((r) => r.status === 401).length).toBeLessThanOrEqual(3);
	expect(rs.every((r) => [401, 410, 429].includes(r.status))).toBe(true);
	// Refused guesses (429) were never checked, so only the 401s used up tries.
	const checked = rs.filter((r) => r.status === 401).length;
	expect((await req(link.url, { body: { passphrase: PASS } })).status).toBe(
		checked >= 3 ? 410 : 200,
	);
});
