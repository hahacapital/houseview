import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	bundleCommand,
	checkHouseviewMcp,
	enumerateUserSkills,
	harnessEnv,
	pluginDir,
	pluginSha,
	pluginSkillNames,
	promptInputSkills,
	repoRoot,
	userSkillRoots,
} from "../src/index.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hv-plugin-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const put = (rel: string, text: string) => {
	const f = join(dir, rel);
	mkdirSync(join(f, ".."), { recursive: true });
	writeFileSync(f, text);
};

describe("plugin paths", () => {
	it("pluginDir is <repo>/plugin; bundleCommand runs its MCP bundle with node", () => {
		expect(pluginDir()).toBe(join(repoRoot(), "plugin"));
		expect(bundleCommand()).toEqual({
			command: "node",
			args: [join(repoRoot(), "plugin", "server", "houseview-mcp.mjs")],
		});
	});

	it("the repo plugin has the houseview skills, config/connect and the event_impact step skills", () => {
		expect(pluginSkillNames()).toEqual([
			"backtest",
			"brief",
			"config",
			"connect",
			"event-impact",
			"houseview",
			"impact-book",
			"impact-macro",
			"impact-news",
			"impact-stock",
			"portfolio",
		]);
	});
});

describe("pluginSha", () => {
	it("is 16 hex chars over sorted paths and contents", () => {
		put("a.txt", "A");
		put("skills/x/SKILL.md", "---\nname: x\n---\n");
		const s = pluginSha(dir);
		expect(s).toMatch(/^[0-9a-f]{16}$/);
		expect(pluginSha(dir)).toBe(s);
		put("a.txt", "B");
		const s2 = pluginSha(dir);
		expect(s2).not.toBe(s);
		// same bytes under another name is another plugin
		rmSync(join(dir, "a.txt"));
		put("b.txt", "B");
		expect(pluginSha(dir)).not.toBe(s2);
		expect(pluginSha()).toMatch(/^[0-9a-f]{16}$/);
	});
});

describe("codex user skills", () => {
	it("roots: ~/.agents/skills, $CODEX_HOME/skills (or ~/.codex/skills), /etc/codex/skills", () => {
		expect(userSkillRoots({ HOME: "/u/me" })).toEqual([
			"/u/me/.agents/skills",
			"/u/me/.codex/skills",
			"/etc/codex/skills",
		]);
		expect(userSkillRoots({ HOME: "/u/me", CODEX_HOME: "/c" })).toEqual([
			"/u/me/.agents/skills",
			"/c/skills",
			"/etc/codex/skills",
		]);
	});

	it("enumerates every SKILL.md under the roots, nested and hidden too", () => {
		put("r1/a/SKILL.md", "x");
		put("r1/a/ref.md", "x");
		put("r1/notskill/readme.md", "x");
		put("r2/.system/b/SKILL.md", "x");
		put("r2/group/c/SKILL.md", "x");
		expect(
			enumerateUserSkills([
				join(dir, "r1"),
				join(dir, "r2"),
				join(dir, "missing"),
			]),
		).toEqual([
			join(dir, "r1/a/SKILL.md"),
			join(dir, "r2/.system/b/SKILL.md"),
			join(dir, "r2/group/c/SKILL.md"),
		]);
	});

	it("reads the skill list and roots out of `codex debug prompt-input`", () => {
		const text = [
			"<skills_instructions>",
			"## Skills",
			"### Skill roots",
			"- `r0` = `/w/.agents/skills`",
			"- `r1` = `/u/me/.agents/skills`",
			"### Available skills",
			"- houseview: 总规则：数据只从工具取。 (file: r0/houseview/SKILL.md)",
			"- share: x (file: r1/share/SKILL.md)",
			"</skills_instructions>",
		].join("\n");
		const out = JSON.stringify([
			{
				type: "message",
				role: "developer",
				content: [{ type: "input_text", text: "hi" }],
			},
			{
				type: "message",
				role: "developer",
				content: [{ type: "input_text", text }],
			},
		]);
		expect(promptInputSkills(out)).toEqual({
			skills: [
				{ name: "houseview", root: "/w/.agents/skills" },
				{ name: "share", root: "/u/me/.agents/skills" },
			],
		});
		// an entry with an absolute path instead of a root key
		const abs = JSON.stringify([
			"<skills_instructions>\n### Available skills\n- x: d (file: /u/me/.agents/skills/x/SKILL.md)\n</skills_instructions>",
		]);
		expect(promptInputSkills(abs)).toEqual({
			skills: [{ name: "x", root: "/u/me/.agents/skills" }],
		});
		// entries the parser cannot read fail closed instead of being dropped
		const block = (entries: string) =>
			JSON.stringify([
				"<skills_instructions>\n## Skills\nA skill is a set of local instructions to follow that is stored in a `SKILL.md` file.\n" +
					`### Skill roots\n- \`r0\` = \`/w/.agents/skills\`\n### Available skills\n- houseview: d (file: r0/houseview/SKILL.md)\n${entries}\n</skills_instructions>`,
			]);
		// the intro's own "`SKILL.md`" (real codex wording) is not an entry
		expect(promptInputSkills(block("")).skills).toEqual([
			{ name: "houseview", root: "/w/.agents/skills" },
		]);
		expect(() =>
			promptInputSkills(
				block("- share: 第一行\n第二行 (file: r1/share/SKILL.md)"),
			),
		).toThrow(/解析不了/);
		expect(() =>
			promptInputSkills(block("- ns:share: d (file: r1/share/SKILL.md)")),
		).toThrow(/解析不了/);
		expect(() =>
			promptInputSkills(block("- odd: d (file: /p/a)b/SKILL.md)")),
		).toThrow(/解析不了/);
		expect(promptInputSkills("[]")).toEqual({ skills: null });
		expect(() => promptInputSkills("not json")).toThrow(/prompt-input/);
	});
});

describe("checkHouseviewMcp", () => {
	it("lists the bundle's tools with an empty home (no daemon)", async () => {
		const home = join(dir, "home");
		mkdirSync(home);
		const tools = await checkHouseviewMcp(
			bundleCommand(),
			harnessEnv(process.env, home),
		);
		expect(tools).toContain("portfolio_get");
	}, 30_000);

	it("a server that does not start fails with houseview MCP 没启动", async () => {
		await expect(
			checkHouseviewMcp(
				{ command: join(dir, "no-such-server"), args: [] },
				harnessEnv(process.env, dir),
			),
		).rejects.toThrow(/houseview MCP 没启动/);
		put("dead.mjs", "process.exit(3)");
		await expect(
			checkHouseviewMcp(
				{ command: "node", args: [join(dir, "dead.mjs")] },
				harnessEnv(process.env, dir),
			),
		).rejects.toThrow(/houseview MCP 没启动/);
	}, 30_000);
});
