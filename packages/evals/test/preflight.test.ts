import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claudeHarness, codexHarness, judgePreflight } from "../src/index.js";

let dir: string;
const saved = process.env.SEC_USER_AGENT;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hv-preflight-"));
	process.env.SEC_USER_AGENT = "should-not-leak";
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	if (saved === undefined) delete process.env.SEC_USER_AGENT;
	else process.env.SEC_USER_AGENT = saved;
});

/**
 * A stand-in CLI with its behaviour baked in (the harness env is an
 * allowlist, so it cannot be steered through env). Records argv and env.
 */
function stub(o: { out: string; code: number }): string {
	const bin = join(dir, "stub.cjs");
	const rec = join(dir, "rec.json");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("stub 1.0"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(rec)}, JSON.stringify({ args: a, env: process.env }));
process.stdout.write(${JSON.stringify(o.out)});
process.exit(${o.code});
`,
	);
	chmodSync(bin, 0o755);
	return bin;
}
const recorded = () =>
	JSON.parse(readFileSync(join(dir, "rec.json"), "utf8")) as {
		args: string[];
		env: Record<string, string>;
	};

// Shapes from the real CLIs (PROBE.md), account fields replaced.
const CLAUDE_IN = JSON.stringify({
	loggedIn: true,
	authMethod: "claude.ai",
	email: "account-id-redacted",
});
const CLAUDE_OUT = JSON.stringify({ loggedIn: false, authMethod: "none" });

describe("claude login preflight", () => {
	it("passes when `claude auth status` says loggedIn, in the allowlisted env", async () => {
		await claudeHarness(stub({ out: CLAUDE_IN, code: 0 })).preflight();
		const r = recorded();
		expect(r.args).toEqual(["auth", "status"]);
		expect(r.env.SEC_USER_AGENT).toBeUndefined();
	});

	it("fails when not logged in, without echoing account details", async () => {
		const err = await claudeHarness(stub({ out: CLAUDE_OUT, code: 1 }))
			.preflight()
			.catch((e: unknown) => e as Error);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toMatch(/没有登录.*claude auth login/);
	});

	it("fails on exit 0 when loggedIn is not true, or output is not JSON", async () => {
		for (const out of [CLAUDE_OUT, "garbage"]) {
			const bin = stub({
				out: out.replace("none", "account-id-redacted"),
				code: 0,
			});
			const err = await claudeHarness(bin)
				.preflight()
				.catch((e: unknown) => e as Error);
			expect((err as Error).message).toMatch(/没有登录/);
			expect((err as Error).message).not.toContain("account-id-redacted");
		}
	});

	it("a missing binary fails the preflight", async () => {
		await expect(
			claudeHarness(join(dir, "no-such-bin")).preflight(),
		).rejects.toThrow(/no-such-bin/);
	});
});

describe("codex preflight", () => {
	const prices = () => {
		const f = join(dir, "prices.yaml");
		writeFileSync(
			f,
			[
				"default_model: m-default",
				"codex:",
				"  m-default: { input_per_mtok: 1, cached_input_per_mtok: 0.1, output_per_mtok: 2 }",
				"",
			].join("\n"),
		);
		return f;
	};

	it("passes when `codex login status` exits 0 and the model has a price", async () => {
		const h = codexHarness(
			stub({ out: "Logged in using ChatGPT\n", code: 0 }),
			prices(),
		);
		await h.preflight();
		await h.preflight("m-default");
		expect(recorded().args).toEqual(["login", "status"]);
		expect(recorded().env.SEC_USER_AGENT).toBeUndefined();
	});

	it("fails when not logged in", async () => {
		const h = codexHarness(stub({ out: "Not logged in\n", code: 1 }), prices());
		await expect(h.preflight()).rejects.toThrow(/没有登录.*codex login/);
	});

	it("fails when the model is not in prices.yaml (cost and budget unknowable)", async () => {
		const h = codexHarness(
			stub({ out: "Logged in using ChatGPT\n", code: 0 }),
			prices(),
		);
		await expect(h.preflight("gpt-unknown")).rejects.toThrow(
			/gpt-unknown.*prices\.yaml/,
		);
	});
});

describe("judgePreflight", () => {
	it("checks the judge binary's version and login", async () => {
		await judgePreflight(stub({ out: CLAUDE_IN, code: 0 }));
		expect(recorded().args).toEqual(["auth", "status"]);
		await expect(
			judgePreflight(stub({ out: CLAUDE_OUT, code: 1 })),
		).rejects.toThrow(/没有登录/);
		await expect(judgePreflight(join(dir, "no-such-judge"))).rejects.toThrow(
			/no-such-judge/,
		);
		expect(existsSync(join(dir, "no-such-judge"))).toBe(false);
	});
});
