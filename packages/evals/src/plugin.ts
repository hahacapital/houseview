import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { pluginDir } from "./paths.js";

function files(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string): void => {
		for (const e of readdirSync(d, { withFileTypes: true })) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push(p);
		}
	};
	walk(dir);
	return out;
}

/**
 * Fingerprint of the plugin: sha256 over every file's relative path (with
 * `/`) and content, in path order; first 16 hex chars.
 */
export function pluginSha(dir = pluginDir()): string {
	const h = createHash("sha256");
	const rels = files(dir)
		.map((f) => relative(dir, f).split(sep).join("/"))
		.sort();
	for (const rel of rels) {
		const body = readFileSync(join(dir, rel));
		h.update(`${rel}\0${body.length}\0`);
		h.update(body);
	}
	return h.digest("hex").slice(0, 16);
}

/** Names (front matter `name:`, else the directory) of the plugin's skills, sorted. */
export function pluginSkillNames(dir = pluginDir()): string[] {
	const root = join(dir, "skills");
	if (!existsSync(root)) return [];
	return readdirSync(root, { withFileTypes: true })
		.filter(
			(e) => e.isDirectory() && existsSync(join(root, e.name, "SKILL.md")),
		)
		.map((e) => {
			const text = readFileSync(join(root, e.name, "SKILL.md"), "utf8");
			const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
			return /^name:\s*(.+?)\s*$/m.exec(fm)?.[1] ?? e.name;
		})
		.sort();
}

/**
 * Once-per-run check that the houseview MCP server starts: spawns it with the
 * run's env, connects over stdio and lists its tools. Needed because codex
 * reports nothing when an MCP server fails to start (no event, nothing on
 * stderr, exit 0: PROBE.md 计划 5 F8), so a dead server cannot be detected
 * per case. Returns the tool names; throws "houseview MCP 没启动" otherwise.
 */
export async function checkHouseviewMcp(
	server: { command: string; args: string[] },
	env: NodeJS.ProcessEnv,
	timeoutMs = 30_000,
): Promise<string[]> {
	const client = new Client({
		name: "houseview-eval-preflight",
		version: "1.0.0",
	});
	const transport = new StdioClientTransport({
		command: server.command,
		args: server.args,
		env: Object.fromEntries(
			Object.entries(env).filter(
				(e): e is [string, string] => e[1] !== undefined,
			),
		),
		stderr: "ignore",
	});
	let timer: NodeJS.Timeout | undefined;
	try {
		const tools = await Promise.race([
			(async () => {
				await client.connect(transport);
				return (await client.listTools()).tools.map((t) => t.name);
			})(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`no answer in ${timeoutMs / 1000} s`)),
					timeoutMs,
				);
			}),
		]);
		if (tools.length === 0) throw new Error("it lists no tools");
		return tools;
	} catch (e) {
		throw new Error(
			`houseview MCP 没启动（${server.command} ${server.args.join(" ")}）：${(e as Error).message}`,
		);
	} finally {
		clearTimeout(timer);
		await client.close().catch(() => {});
		await transport.close().catch(() => {});
	}
}
