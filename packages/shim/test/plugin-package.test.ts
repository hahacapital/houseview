import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ALL_TOOL_SPECS,
	READ_ONLY_TOOLS,
	TOOLS_NEEDING_CONFIRM,
	toolListEntry,
} from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { BACKTEST_TOOLS } from "../../protocol/src/tools/backtest.js";
import { READ_TOOLS } from "../../protocol/src/tools/read.js";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const PLUGIN = join(ROOT, "plugin");
const PLUGIN_ROOT_VAR = "$" + "{CLAUDE_PLUGIN_ROOT}";

// biome-ignore lint/suspicious/noExplicitAny: test reads loosely typed JSON
const readJson = (rel: string): any =>
	JSON.parse(readFileSync(join(ROOT, rel), "utf8"));

describe("plugin package", () => {
	test("manifests agree", () => {
		const claude = readJson("plugin/.claude-plugin/plugin.json");
		const codex = readJson("plugin/.codex-plugin/plugin.json");
		expect(claude.name).toBe("houseview");
		expect(codex.name).toBe("houseview");
		expect(codex.version).toBe(claude.version);
		expect(codex.description).toBe(claude.description);
	});

	test("MCP configs pass HOUSEVIEW_HOME and HOUSEVIEW_TOKEN through without setting them", () => {
		const claude = readJson("plugin/.mcp.json").mcpServers.houseview;
		expect(claude.env).toBeUndefined();
		expect(claude.args[0].startsWith(`${PLUGIN_ROOT_VAR}/`)).toBe(true);
		expect(claude.timeout).toBeGreaterThanOrEqual(330000);
		const claudeFile = join(
			PLUGIN,
			claude.args[0].replace(`${PLUGIN_ROOT_VAR}/`, ""),
		);
		expect(existsSync(claudeFile)).toBe(true);

		const codex = readJson("plugin/.codex-mcp.json").mcpServers.houseview;
		expect(codex.env).toBeUndefined();
		expect(codex.env_vars).toEqual(
			expect.arrayContaining(["HOUSEVIEW_HOME", "HOUSEVIEW_TOKEN"]),
		);
		expect(codex.tool_timeout_sec).toBeGreaterThanOrEqual(330);
		expect(codex.cwd).toBe(".");
		expect(existsSync(resolve(PLUGIN, codex.cwd, codex.args[0]))).toBe(true);
	});

	// Codex 0.173+ reads the server from the root mcp.json and overlays only env_vars
	// from .codex-mcp.json, so per-tool approval_mode there would be ignored; a user's
	// config.toml can only tighten a plugin server's approval. What works is the MCP
	// readOnlyHint annotation: Codex's default approval mode runs those tools without
	// asking (also under codex exec) and asks for every unannotated tool.
	test("Codex runs exactly the read-only group without asking", () => {
		const group = [...READ_TOOLS, ...BACKTEST_TOOLS].map((t) => t.name);
		const hinted = ALL_TOOL_SPECS.filter(
			(t) => toolListEntry(t).annotations?.readOnlyHint === true,
		).map((t) => t.name);
		expect(hinted).toEqual(group);
		expect(READ_ONLY_TOOLS()).toEqual(group);
		for (const t of ALL_TOOL_SPECS.filter((t) => t.mainOnly || t.confirm))
			expect(hinted, t.name).not.toContain(t.name);
		expect(TOOLS_NEEDING_CONFIRM().filter((n) => hinted.includes(n))).toEqual(
			[],
		);
		for (const file of ["plugin/.codex-mcp.json", "plugin/mcp.json"])
			for (const s of Object.values(readJson(file).mcpServers) as Array<
				Record<string, unknown>
			>)
				for (const k of [
					"default_tools_approval_mode",
					"tools",
					"enabled_tools",
					"disabled_tools",
				])
					expect(s, `${file} ${k}`).not.toHaveProperty(k);
	});

	test("marketplaces point at the plugin", () => {
		const claude = readJson(".claude-plugin/marketplace.json");
		const codex = readJson(".agents/plugins/marketplace.json");
		const paths = [
			claude.plugins[0].source,
			codex.plugins[0].source.path,
		] as string[];
		for (const p of paths) {
			const dir = resolve(ROOT, p);
			expect(dir).toBe(PLUGIN);
			expect(existsSync(join(dir, ".claude-plugin/plugin.json"))).toBe(true);
			expect(existsSync(join(dir, ".codex-plugin/plugin.json"))).toBe(true);
			expect(existsSync(join(dir, "plugin.json"))).toBe(true);
		}
	});

	// Agent Plugins 1.0 (github.com/agentplugins/agent-plugins-spec, spec/1.0.0.md): the
	// root plugin.json and mcp.json. Codex 0.146+ reads these instead of .codex-plugin's MCP
	// file once plugin.json exists; Claude Code still reads its own two files.
	describe("Agent Plugins 1.0", () => {
		const SPEC = "https://agent-plugins.org/schemas/1.0.0";
		const NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

		test("root plugin.json uses only the closed 1.0 fields and matches the vendor manifests", () => {
			const m = readJson("plugin/plugin.json");
			const allowed = [
				"$schema",
				"name",
				"version",
				"description",
				"author",
				"homepage",
				"repository",
				"license",
				"keywords",
				"extensions",
			];
			expect(Object.keys(m).filter((k) => !allowed.includes(k))).toEqual([]);
			expect(m.$schema).toBe(`${SPEC}/plugin.schema.json`);
			expect(m.name).toMatch(NAME);
			expect(m.name.length).toBeLessThanOrEqual(64);
			expect(
				Object.keys(m.author ?? {}).filter(
					(k) => !["name", "email", "url"].includes(k),
				),
			).toEqual([]);
			const claude = readJson("plugin/.claude-plugin/plugin.json");
			expect(m.name).toBe(claude.name);
			expect(m.version).toBe(claude.version);
			expect(m.description).toBe(claude.description);
		});

		test("mcp.json is a closed 1.0 stdio entry for the same server the vendor files name", () => {
			const c = readJson("plugin/mcp.json");
			expect(Object.keys(c).sort()).toEqual(["$schema", "mcpServers"]);
			expect(c.$schema).toBe(`${SPEC}/mcp.schema.json`);
			// Codex overlays .codex-mcp.json's env_vars onto the server of the same name.
			expect(Object.keys(c.mcpServers)).toEqual(
				Object.keys(readJson("plugin/.codex-mcp.json").mcpServers),
			);
			expect(Object.keys(c.mcpServers)).toEqual(
				Object.keys(readJson("plugin/.mcp.json").mcpServers),
			);
			for (const s of Object.values(c.mcpServers) as Array<
				Record<string, unknown>
			>) {
				expect(
					Object.keys(s).filter(
						(k) => !["type", "command", "args", "env", "cwd"].includes(k),
					),
				).toEqual([]);
				expect(s.type).toBe("stdio");
				// One executable token: a bare name or a contained ./ path.
				expect(s.command).toMatch(/^(?:\.\/[^\s]+|[^\s/]+)$/);
				expect(s.env).toBeUndefined();
				const entry = (s.args as string[])[0] ?? "";
				const root = "$" + "{PLUGIN_ROOT}/";
				expect(entry.startsWith(root)).toBe(true);
				expect(existsSync(join(PLUGIN, entry.slice(root.length)))).toBe(true);
			}
		});

		test("every skill meets the Agent Skills name and description rules", () => {
			// Agent Skills fields, plus the one Claude Code field the event_impact step skills
			// need; a strict Agent Skills validator would skip those four skills.
			const fields = [
				"name",
				"description",
				"license",
				"compatibility",
				"metadata",
				"allowed-tools",
				"disable-model-invocation",
			];
			const dirs = readdirSync(join(PLUGIN, "skills"), {
				withFileTypes: true,
			}).filter((d) => d.isDirectory());
			expect(dirs.length).toBeGreaterThan(0);
			for (const d of dirs) {
				const text = readFileSync(
					join(PLUGIN, "skills", d.name, "SKILL.md"),
					"utf8",
				);
				const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
				const keys = [...fm.matchAll(/^([A-Za-z][\w-]*):/gm)].map(
					(m) => m[1] ?? "",
				);
				expect(keys.filter((k) => !fields.includes(k))).toEqual([]);
				const name = /^name: *(.*)$/m.exec(fm)?.[1]?.trim();
				expect(name).toBe(d.name);
				expect(name).toMatch(/^(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);
				const desc = /^description: *(.*)$/m.exec(fm)?.[1]?.trim() ?? "";
				expect(desc.length).toBeGreaterThan(0);
				expect(desc.length).toBeLessThanOrEqual(1024);
			}
		});
	});

	test("the hook text is short and names the skill", () => {
		const text = readFileSync(join(PLUGIN, "hooks/session-start.txt"), "utf8");
		expect(text.trim().length).toBeLessThanOrEqual(300);
		expect(text).toContain("houseview");
		const hooks = readJson("plugin/hooks/hooks.json");
		const entry = hooks.hooks.SessionStart[0];
		expect(entry.matcher).toBe("startup");
		expect(entry.hooks[0].command).toBe(
			`cat "${PLUGIN_ROOT_VAR}/hooks/session-start.txt"`,
		);
	});
});
