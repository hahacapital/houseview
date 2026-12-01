import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Daemon, rpc, startDaemon } from "@houseview/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
let runHome: string;
let downHome: string;
let daemon: Daemon;
const clients: Client[] = [];

beforeAll(async () => {
	runHome = mkdtempSync(join(tmpdir(), "hv-s-"));
	downHome = mkdtempSync(join(tmpdir(), "hv-s-"));
	daemon = await startDaemon({ home: runHome });
});
afterEach(async () => {
	for (const c of clients.splice(0)) await c.close();
});
afterAll(async () => {
	await daemon.close();
	rmSync(runHome, { recursive: true, force: true });
	rmSync(downHome, { recursive: true, force: true });
});

async function connect(home: string, token?: string): Promise<Client> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: process.env.HOME ?? "",
		HOUSEVIEW_HOME: home,
	};
	if (token) env.HOUSEVIEW_TOKEN = token;
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: ["--import", "tsx", MAIN],
		env,
		stderr: "ignore",
	});
	const client = new Client({ name: "test", version: "0.0.0" });
	clients.push(client);
	await client.connect(transport);
	return client;
}

const text = (r: unknown): string =>
	((r as { content: { text: string }[] }).content[0] as { text: string }).text;

async function seriesToken(): Promise<string> {
	const r = (await rpc(runHome, "token.issue", {
		scopes: ["series"],
		ttl_sec: 600,
	})) as { token: string };
	return r.token;
}

describe("daemon running", () => {
	test("no token lists all 8 tools", async () => {
		const c = await connect(runHome);
		expect((await c.listTools()).tools).toHaveLength(8);
	});
	test("series token lists 2 tools", async () => {
		const c = await connect(runHome, await seriesToken());
		expect((await c.listTools()).tools).toHaveLength(2);
	});
	test("series_search succeeds", async () => {
		const c = await connect(runHome);
		const r = await c.callTool({
			name: "series_search",
			arguments: { q: "CPI" },
		});
		expect(r.isError).toBeFalsy();
		expect(r.structuredContent).toBeDefined();
	});
	test("out-of-scope tool is an error mentioning 范围", async () => {
		const c = await connect(runHome, await seriesToken());
		const r = await c.callTool({ name: "portfolio_get", arguments: {} });
		expect(r.isError).toBe(true);
		expect(text(r)).toContain("范围");
	});
});

describe("daemon down", () => {
	test("lists static 8 tools", async () => {
		const c = await connect(downHome);
		expect((await c.listTools()).tools).toHaveLength(8);
	});
	test("call returns error with start hint", async () => {
		const c = await connect(downHome);
		const r = await c.callTool({
			name: "series_search",
			arguments: { q: "CPI" },
		});
		expect(r.isError).toBe(true);
		expect(text(r)).toContain("houseview daemon start");
	});
	test("with a token lists nothing", async () => {
		const c = await connect(downHome, "hvt_x.y");
		expect((await c.listTools()).tools).toHaveLength(0);
	});
});
