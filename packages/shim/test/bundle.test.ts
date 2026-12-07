import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Daemon, startDaemon } from "@houseview/core";
import { READ_ONLY_TOOLS, TOOL_SPECS } from "@houseview/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const COMMITTED = join(ROOT, "plugin/server/houseview-mcp.mjs");
const BUILD_SCRIPT = join(ROOT, "scripts/build-plugin.mjs");

let work: string;
let bundleCopy: string;
let runHome: string;
let downHome: string;
let daemon: Daemon;
const clients: Client[] = [];

beforeAll(async () => {
	work = mkdtempSync(join(tmpdir(), "hv-b-"));
	runHome = mkdtempSync(join(tmpdir(), "hv-b-"));
	downHome = mkdtempSync(join(tmpdir(), "hv-b-"));
	bundleCopy = join(work, "houseview-mcp.mjs");
	copyFileSync(COMMITTED, bundleCopy);
	daemon = await startDaemon({ home: runHome });
});
afterEach(async () => {
	for (const c of clients.splice(0)) await c.close();
});
afterAll(async () => {
	await daemon?.close();
	for (const d of [work, runHome, downHome])
		rmSync(d, { recursive: true, force: true });
});

async function connect(home: string): Promise<Client> {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [bundleCopy],
		cwd: work,
		env: {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			HOUSEVIEW_HOME: home,
		},
		stderr: "ignore",
	});
	const client = new Client({ name: "test", version: "0.0.0" });
	clients.push(client);
	await client.connect(transport);
	return client;
}

const text = (r: unknown): string =>
	((r as { content: { text: string }[] }).content[0] as { text: string }).text;

describe("plugin bundle", () => {
	test("bundle is up to date", async () => {
		const { buildBundle } = await import(BUILD_SCRIPT);
		const fresh = join(work, "fresh.mjs");
		await buildBundle(fresh);
		const same = readFileSync(fresh).equals(readFileSync(COMMITTED));
		expect(
			same,
			"plugin/server/houseview-mcp.mjs is stale; run: pnpm build:plugin",
		).toBe(true);
	});
	test("a copied bundle lists the tools without the repo", async () => {
		const c = await connect(downHome);
		const names = new Set((await c.listTools()).tools.map((t) => t.name));
		const expected = new Set(TOOL_SPECS.map((t) => t.name));
		expect(expected.size).toBe(29);
		expect(names).toEqual(expected);
	});
	test("only read-only tools carry readOnlyHint, with or without the daemon", async () => {
		// Codex's default MCP approval mode runs readOnlyHint tools without asking;
		// every other tool must stay unannotated so it still prompts.
		for (const home of [downHome, runHome]) {
			const c = await connect(home);
			const tools = (await c.listTools()).tools;
			const hinted = tools
				.filter((t) => t.annotations?.readOnlyHint === true)
				.map((t) => t.name);
			expect(hinted, home).toEqual(READ_ONLY_TOOLS());
			for (const t of tools)
				if (!READ_ONLY_TOOLS().includes(t.name))
					expect(t.annotations, t.name).toBeUndefined();
		}
	});
	test("a copied bundle reports the daemon is not running", async () => {
		const c = await connect(downHome);
		const r = await c.callTool({ name: "portfolio_get", arguments: {} });
		expect(r.isError).toBe(true);
		expect(text(r)).toContain("Houseview 没在运行");
		expect(text(r)).toContain("houseview daemon start");
	});
	test("a copied bundle serves a running daemon", async () => {
		const c = await connect(runHome);
		const r = await c.callTool({ name: "reconcile_status", arguments: {} });
		expect(r.isError).toBeFalsy();
		expect(() => JSON.parse(text(r))).not.toThrow();
	});
});
