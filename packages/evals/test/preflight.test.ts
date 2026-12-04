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
import { preflightRun } from "../src/harness/common.js";
import {
	claudeHarness,
	codexHarness,
	judgePreflight,
	PROMPT_INPUT_TIMEOUT_MS,
	pluginDir,
} from "../src/index.js";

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

describe("codex skills preflight (codex debug prompt-input)", () => {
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
	/** A codex stand-in whose prompt-input lists the workdir skills (+ `extra`). */
	function promptInput(extra: string[]): string {
		const bin = join(dir, "codex-pi.cjs");
		const rec = join(dir, "rec.json");
		writeFileSync(
			bin,
			`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("stub 1.0"); process.exit(0); }
if (a[0] === "login") { console.log("Logged in using ChatGPT"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(rec)}, JSON.stringify({ args: a, env: process.env, cwd: process.cwd() }));
const root = path.join(process.cwd(), ".agents", "skills");
const names = fs.existsSync(root) ? fs.readdirSync(root) : [];
const lines = ["<skills_instructions>", "### Skill roots", "- \`r0\` = \`" + root + "\`", "- \`r1\` = \`/u/me/.agents/skills\`", "### Available skills"];
for (const n of names) lines.push("- " + n + ": d (file: r0/" + n + "/SKILL.md)");
for (const n of ${JSON.stringify(extra)}) lines.push("- " + n + ": d (file: r1/" + n + "/SKILL.md)");
lines.push("</skills_instructions>");
console.log(JSON.stringify([{ type: "message", role: "developer", content: [{ type: "input_text", text: lines.join("\\n") }] }]));
`,
		);
		chmodSync(bin, 0o755);
		return bin;
	}

	it("passes when only the houseview skills are listed", async () => {
		const h = codexHarness(promptInput([]), prices(), { skillRoots: [] });
		await h.preflight(undefined, { pluginDir: pluginDir() });
		const r = JSON.parse(readFileSync(join(dir, "rec.json"), "utf8")) as {
			args: string[];
			cwd: string;
			env: Record<string, string>;
		};
		expect(r.args.slice(0, 2)).toEqual(["debug", "prompt-input"]);
		expect(r.args).toContain("skills.bundled.enabled=false");
		expect(r.args).not.toContain("skills.include_instructions=false");
		expect(r.env.SEC_USER_AGENT).toBeUndefined();
		expect(existsSync(r.cwd)).toBe(false); // temp workdir removed
	});

	it("aborts when another skill shows up", async () => {
		const h = codexHarness(promptInput(["share"]), prices(), {
			skillRoots: [],
		});
		await expect(
			h.preflight(undefined, { pluginDir: pluginDir() }),
		).rejects.toThrow(/share/);
	});

	it("prompt-input gets a generous timeout of its own (it starts the user's MCP servers)", async () => {
		// PROBE.md 计划 5: prompt-input reads the real ~/.codex/config.toml and
		// starts/connects its MCP servers, so it can take far longer than --version
		expect(PROMPT_INPUT_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
		const slow = join(dir, "slow.cjs");
		writeFileSync(
			slow,
			`#!/usr/bin/env node
if (process.argv[2] === "login") { console.log("Logged in"); process.exit(0); }
setTimeout(() => {}, 5000);
`,
		);
		chmodSync(slow, 0o755);
		const h = codexHarness(slow, prices(), {
			skillRoots: [],
			promptInputTimeoutMs: 300,
		});
		await expect(
			h.preflight(undefined, { pluginDir: pluginDir() }),
		).rejects.toThrow(/prompt-input 失败.*超时/);
	});

	it("preflightRun honours timeoutMs", async () => {
		const cap = await preflightRun(
			process.execPath,
			["-e", "setTimeout(() => {}, 5000)"],
			{ timeoutMs: 200 },
		);
		expect(cap.timedOut).toBe(true);
	});

	it("is skipped without the plugin", async () => {
		const h = codexHarness(promptInput(["share"]), prices(), {
			skillRoots: [],
		});
		await h.preflight();
		expect(existsSync(join(dir, "rec.json"))).toBe(false);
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
