import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Daemon, rpc, startDaemon } from "@houseview/core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { createShim } from "../src/forward.js";

// Nearly every case starts the shim (and the daemon its startup self-check) through
// tsx, which under heavy load takes many seconds. The limits are for a true hang only.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
/** spawnSync cannot be interrupted by the test timeout, so a hang is ended here. */
const SPAWN_TIMEOUT_MS = 50_000;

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
	test("no token lists all 20 tools", async () => {
		const c = await connect(runHome);
		expect((await c.listTools()).tools).toHaveLength(29);
	});
	test("series token lists 2 tools", async () => {
		const c = await connect(runHome, await seriesToken());
		expect((await c.listTools()).tools).toHaveLength(2);
	});
	test("series_search succeeds, array result wrapped", async () => {
		const c = await connect(runHome);
		const r = await c.callTool({
			name: "series_search",
			arguments: { q: "CPI" },
		});
		expect(r.isError).toBeFalsy();
		const parsed = JSON.parse(text(r));
		expect(Array.isArray(parsed)).toBe(true);
		expect(r.structuredContent).toEqual({ result: parsed });
	});
	test("every listed tool has object inputSchema", async () => {
		const c = await connect(runHome);
		for (const t of (await c.listTools()).tools)
			expect(t.inputSchema.type).toBe("object");
	});
	test("bad token lists nothing", async () => {
		const c = await connect(runHome, "hvt_bad.token");
		expect((await c.listTools()).tools).toHaveLength(0);
	});
	test("out-of-scope tool is an error mentioning 范围", async () => {
		const c = await connect(runHome, await seriesToken());
		const r = await c.callTool({ name: "portfolio_get", arguments: {} });
		expect(r.isError).toBe(true);
		expect(text(r)).toContain("范围");
	});
});

describe("daemon down", () => {
	test("lists the static tools", async () => {
		const c = await connect(downHome);
		const tools = (await c.listTools()).tools;
		expect(tools).toHaveLength(29);
		for (const t of tools) expect(t.inputSchema.type).toBe("object");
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

describe("engine-backed tools", () => {
	const FAKE = fileURLToPath(
		new URL("../../core/test/support/fake-engine.mjs", import.meta.url),
	);
	const rule = {
		asset: "TST",
		signal: "1 > 0",
		period: { start: "2026-01-05", end: "2026-01-16" },
	};
	async function inProcess(home: string): Promise<Client> {
		const server = createShim({ home });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(a);
		const c = new Client({ name: "test", version: "0.0.0" });
		clients.push(c);
		await c.connect(b);
		return c;
	}

	test("backtest_run waits past the 10 s rpc default for a slow engine", async () => {
		const h = mkdtempSync(join(tmpdir(), "hv-s-"));
		const d = await startDaemon({
			home: h,
			dataengineCommand: [
				process.execPath,
				FAKE,
				"--backtest",
				"--delay=11000",
			],
		});
		try {
			const c = await inProcess(h);
			const t0 = Date.now();
			const r = await c.callTool(
				{ name: "backtest_run", arguments: { rule } },
				undefined,
				{ timeout: 60_000 },
			);
			expect(Date.now() - t0).toBeGreaterThan(10_000);
			expect(r.isError, text(r)).toBeFalsy();
			expect(JSON.parse(text(r)).runId).toMatch(/^[0-9a-f]{16}$/);
		} finally {
			await d.close();
			rmSync(h, { recursive: true, force: true });
		}
	}, 30_000);

	test("an engine timeout is an error naming DataEngine 不可用：超时", async () => {
		const h = mkdtempSync(join(tmpdir(), "hv-s-"));
		const d = await startDaemon({
			home: h,
			dataengineCommand: [process.execPath, FAKE], // never answers backtest_run
			dataengineTimeouts: { timeoutMs: 200 },
		});
		try {
			const c = await inProcess(h);
			const r = await c.callTool({ name: "backtest_run", arguments: { rule } });
			expect(r.isError).toBe(true);
			expect(text(r)).toBe("DataEngine 不可用：超时");
		} finally {
			await d.close();
			rmSync(h, { recursive: true, force: true });
		}
	});
});

describe("robustness", () => {
	test("connection closed by daemon gives isError, shim survives", async () => {
		const h = mkdtempSync(join(tmpdir(), "hv-s-"));
		mkdirSync(join(h, "run"));
		const srv = net.createServer((s) => s.destroy());
		await new Promise<void>((r) =>
			srv.listen(join(h, "run", "houseviewd.sock"), r),
		);
		try {
			const c = await connect(h);
			for (let i = 0; i < 2; i++) {
				const r = await c.callTool({ name: "series_search", arguments: {} });
				expect(r.isError).toBe(true);
				expect(text(r).length).toBeGreaterThan(0);
			}
			expect((await c.listTools()).tools).toHaveLength(0);
		} finally {
			await new Promise((r) => srv.close(r));
			rmSync(h, { recursive: true, force: true });
		}
	});
	test("too-long socket path is named in the tool error, not connect EINVAL", async () => {
		const long = join(downHome, "a".repeat(100));
		const c = await connect(long);
		const r = await c.callTool({ name: "series_search", arguments: {} });
		expect(r.isError).toBe(true);
		expect(text(r)).toContain(join(long, "run", "houseviewd.sock"));
		expect(text(r)).toContain("HOUSEVIEW_HOME");
		expect(text(r)).not.toContain("EINVAL");
	});
	test("empty HOUSEVIEW_TOKEN exits 1 (fail closed, never main agent)", () => {
		const r = spawnSync(process.execPath, ["--import", "tsx", MAIN], {
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				HOUSEVIEW_HOME: downHome,
				HOUSEVIEW_TOKEN: "",
			},
			encoding: "utf8",
			timeout: SPAWN_TIMEOUT_MS,
		});
		expect(r.status).toBe(1);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("HOUSEVIEW_TOKEN");
	});
	test("createShim with an empty token sends it and gets nothing", async () => {
		const server = createShim({ home: runHome, token: "" });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(a);
		const c = new Client({ name: "test", version: "0.0.0" });
		clients.push(c);
		await c.connect(b);
		expect((await c.listTools()).tools).toHaveLength(0);
		const r = await c.callTool({ name: "series_search", arguments: {} });
		expect(r.isError).toBe(true);
		expect(text(r)).toContain("token");
	});
	test("shim module graph does not load core's storage (better-sqlite3)", () => {
		const probe = (target: string) => {
			const r = spawnSync(
				process.execPath,
				[
					"--import",
					"tsx",
					"--input-type=module",
					"-e",
					`import { createRequire } from "node:module";
const M = createRequire(import.meta.url)("node:module");
await import(process.argv[1]);
process.stdout.write(String(Object.keys(M._cache).some((k) => k.includes("better-sqlite3"))));`,
					target,
				],
				{
					encoding: "utf8",
					cwd: fileURLToPath(new URL("..", import.meta.url)),
					timeout: SPAWN_TIMEOUT_MS,
				},
			);
			expect(r.status, r.stderr).toBe(0);
			return r.stdout;
		};
		// Control: the full core barrel does load it, so the probe can see it.
		expect(
			probe(fileURLToPath(new URL("../../core/src/index.ts", import.meta.url))),
		).toBe("true");
		expect(
			probe(fileURLToPath(new URL("../src/forward.ts", import.meta.url))),
		).toBe("false");
		// main.ts starts serving on import, so check its imports statically.
		for (const f of ["../src/main.ts", "../src/forward.ts"])
			expect(readFileSync(new URL(f, import.meta.url), "utf8")).not.toMatch(
				/from "@houseview\/core"/,
			);
	});
	test("empty HOUSEVIEW_HOME exits 1", () => {
		const r = spawnSync(process.execPath, ["--import", "tsx", MAIN], {
			env: {
				PATH: process.env.PATH,
				HOME: process.env.HOME,
				HOUSEVIEW_HOME: "",
			},
			encoding: "utf8",
			timeout: SPAWN_TIMEOUT_MS,
		});
		expect(r.status).toBe(1);
		expect(r.stdout).toBe("");
		expect(r.stderr).toContain("HOUSEVIEW_HOME");
	});
});

describe("client name forwarding", () => {
	test("tools.list and tools.call carry the MCP clientInfo.name", async () => {
		const h = mkdtempSync(join(tmpdir(), "hv-s-"));
		mkdirSync(join(h, "run"));
		const seen: { method: string; params: Record<string, unknown> }[] = [];
		// A fake daemon that records each request and answers it.
		const srv = net.createServer((s) => {
			let buf = "";
			s.on("data", (d) => {
				buf += d.toString();
				for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
					const req = JSON.parse(buf.slice(0, i));
					buf = buf.slice(i + 1);
					seen.push({ method: req.method, params: req.params });
					const result =
						req.method === "tools.list" ? { tools: [] } : { result: {} };
					s.write(`${JSON.stringify({ id: req.id, result })}\n`);
				}
			});
		});
		await new Promise<void>((r) =>
			srv.listen(join(h, "run", "houseviewd.sock"), r),
		);
		try {
			const server = createShim({ home: h, token: "hvt_x.y" });
			const [a, b] = InMemoryTransport.createLinkedPair();
			await server.connect(a);
			const c = new Client({ name: "codex-mcp-client", version: "0.0.0" });
			clients.push(c);
			await c.connect(b);
			await c.listTools();
			await c.callTool({ name: "news_query", arguments: {} });
			expect(seen.map((x) => [x.method, x.params.client])).toEqual([
				["tools.list", "codex-mcp-client"],
				["tools.call", "codex-mcp-client"],
			]);
			expect(seen[1]?.params.token).toBe("hvt_x.y");
		} finally {
			await new Promise((r) => srv.close(r));
			rmSync(h, { recursive: true, force: true });
		}
	});
	test("an overlong client name is cut to what the daemon accepts", async () => {
		const server = createShim({ home: runHome });
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(a);
		const c = new Client({ name: "x".repeat(300), version: "0.0.0" });
		clients.push(c);
		await c.connect(b);
		expect((await c.listTools()).tools).toHaveLength(29);
		const r = await c.callTool({
			name: "series_search",
			arguments: { q: "CPI" },
		});
		expect(r.isError, text(r)).toBeFalsy();
	});
});
