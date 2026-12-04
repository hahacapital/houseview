import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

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
		}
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
