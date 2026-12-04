import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function repoRoot(): string {
	let d = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		if (existsSync(join(d, "pnpm-workspace.yaml"))) return d;
		const up = dirname(d);
		if (up === d) throw new Error("pnpm-workspace.yaml not found above evals");
		d = up;
	}
}

export function evalsDir(): string {
	return process.env.HOUSEVIEW_EVALS_DIR || join(repoRoot(), "evals");
}

export function evalDataDir(): string {
	return process.env.HOUSEVIEW_EVAL_DATA || join(evalsDir(), ".data");
}

export function shimCommand(): { command: string; args: string[] } {
	const root = repoRoot();
	return {
		command: join(root, "node_modules", ".bin", "tsx"),
		args: [join(root, "packages", "shim", "src", "main.ts")],
	};
}

/** The Claude Code / Codex plugin shipped in the repo. */
export function pluginDir(): string {
	return join(repoRoot(), "plugin");
}

/**
 * The houseview MCP server every eval run uses, with or without the plugin:
 * the plugin's committed bundle, so evals test what the user installs. Needs
 * a system `node` >= 22 on the harness PATH. shimCommand() is for unit tests.
 */
export function bundleCommand(): { command: string; args: string[] } {
	return {
		command: "node",
		args: [join(pluginDir(), "server", "houseview-mcp.mjs")],
	};
}
