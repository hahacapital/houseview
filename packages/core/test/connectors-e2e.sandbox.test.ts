/**
 * Agent-written connector end to end under real bubblewrap (plan 6 I2): a
 * stdlib main.py fetches from a local HTTPS server (its test CA arrives on
 * stdin as ca_pem) through the allowlisting proxy, then propose → test →
 * confirmed install → scheduled job → series.sqlite. Skipped where bwrap or
 * user namespaces are missing; HOUSEVIEW_REQUIRE_BWRAP=1 makes that a failure.
 *
 *   pnpm vitest run packages/core/test/connectors-e2e.sandbox.test.ts
 */
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { createServer, type Server } from "node:https";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConfigService } from "../src/config/service.js";
import type { DaemonServices } from "../src/daemon/services.js";
import { AgentConnectors, agentConnectorJob } from "../src/sandbox/agent.js";
import {
	type PythonRuntime,
	resolvePythonRuntime,
	sandboxAvailability,
} from "../src/sandbox/bwrap.js";
import { runSandboxed } from "../src/sandbox/connector.js";
import { StateStore } from "../src/state/store.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import type { ToolContext } from "../src/tools/context.js";
import { callTool } from "../src/tools/registry.js";

const availability = sandboxAvailability();
const required = process.env.HOUSEVIEW_REQUIRE_BWRAP === "1";
const NOW = DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });

const MAIN = `
import json, ssl, sys, urllib.request
cfg = json.load(sys.stdin)
ctx = ssl.create_default_context(cadata=cfg["ca_pem"])
opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx))
with opener.open("https://api.example.com/rent.json", timeout=20) as r:
    data = json.load(r)
for d, v in data:
    if cfg["since"] is None or d >= cfg["since"]:
        print(json.dumps({"series_id": "rent", "obs_date": d, "value": v}))
`;

const SPEC = {
	id: "gpu",
	name: "GPU 租金",
	description: "H100 每小时租金",
	domains: ["example.com"],
	series: [
		{
			id: "rent",
			name: "H100 租金",
			unit: "USD/h",
			freq: "daily",
			release_lag_days: 1,
			license_note: "测试数据",
		},
	],
	history_start: "2026-11-01",
};

function chmodTree(p: string): void {
	const st = statSync(p);
	chmodSync(p, st.isDirectory() ? 0o755 : 0o644);
	if (st.isDirectory()) for (const n of readdirSync(p)) chmodTree(join(p, n));
}

describe.skipIf(!availability.ok && !required)(
	"agent connector end to end (bubblewrap)",
	() => {
		let root: string;
		let python: PythonRuntime;
		let server: Server;
		let port: number;
		let caPem: string;

		beforeAll(async () => {
			if (!availability.ok)
				throw new Error(`HOUSEVIEW_REQUIRE_BWRAP=1: ${availability.reason}`);
			python = resolvePythonRuntime();
			root = mkdtempSync(join(tmpdir(), "hv-conn-e2e-"));
			const key = join(root, "key.pem");
			const cert = join(root, "cert.pem");
			const gen = spawnSync(
				"openssl",
				[
					"req",
					"-x509",
					"-newkey",
					"rsa:2048",
					"-nodes",
					"-days",
					"2",
					"-subj",
					"/CN=api.example.com",
					"-addext",
					"subjectAltName=DNS:api.example.com",
					"-keyout",
					key,
					"-out",
					cert,
				],
				{ encoding: "utf8" },
			);
			if (gen.status !== 0) throw new Error(`openssl: ${gen.stderr}`);
			caPem = readFileSync(cert, "utf8");
			server = createServer(
				{ key: readFileSync(key), cert: readFileSync(cert) },
				(_req, res) => {
					res.setHeader("content-type", "application/json");
					res.end(
						JSON.stringify([
							["2026-11-30", 1.5],
							["2026-12-01", 1.6],
							["2026-12-02", 1.7],
						]),
					);
				},
			);
			await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
			port = (server.address() as { port: number }).port;
		});
		afterAll(async () => {
			await new Promise<void>((r) => server?.close(() => r()));
			if (root) {
				chmodTree(root);
				rmSync(root, { recursive: true, force: true });
			}
		});

		it("propose → sandboxed test → confirmed install → job stores the rows", async () => {
			const home = join(root, "home");
			mkdirSync(join(home, "config"), { recursive: true });
			const clock = () => NOW;
			const state = new StateStore(join(home, "state", "state.sqlite"), clock);
			const series = new SqliteSeriesStore(join(home, "series.sqlite"));
			const ctx = { clock, home, series } as unknown as ToolContext;
			const config = new ConfigService({
				home,
				clock,
				state,
				ctx,
				localZone: "America/New_York",
			});
			config.store.load();
			const conns = new AgentConnectors({
				home,
				clock,
				series,
				config,
				extraInput: { ca_pem: caPem },
				run: (o) =>
					runSandboxed(
						{ ...o, python },
						{
							// api.example.com "resolves" publicly; the tunnel lands on the local server.
							proxy: {
								lookup: async () => ["93.184.216.34"],
								dial: () => createConnection(port, "127.0.0.1"),
							},
						},
					),
			});
			const services = { config, ctx, state, connectors: conns };
			ctx.services = services as unknown as DaemonServices;
			conns.start();
			try {
				const call = (name: string, args: unknown) =>
					// biome-ignore lint/suspicious/noExplicitAny: arbitrary result shapes
					callTool(ctx, name, args, "all") as Promise<any>;
				const { staging_sha256: sha } = await call("connector_propose", {
					spec: SPEC,
					code: MAIN,
				});
				const t = await call("connector_test", {
					id: "gpu",
					staging_sha256: sha,
				});
				expect(t.errors).toEqual([]);
				expect(t.ok).toBe(true);
				expect(t.rows).toBe(3);
				expect(t.domains_used).toEqual(["api.example.com"]);
				expect(series.query(["alt:gpu:rent"], "2100-01-01T00:00:00Z")).toEqual({
					"alt:gpu:rent": [],
				});

				const p = await call("config_propose", {
					change: {
						target: "connector_install",
						connector_id: "gpu",
						staging_sha256: sha,
						schedule_cron: "0 19 * * 1-5",
					},
				});
				expect(
					(await call("config_apply", { proposal_id: p.proposal_id })).status,
				).toBe("applied");

				const j = await agentConnectorJob(
					services as unknown as DaemonServices,
					{
						payload: { connector_id: "gpu" },
					},
				);
				expect(j.status).toBe("succeeded");
				const obs = series.query(["alt:gpu:rent"], "2100-01-01T00:00:00Z")[
					"alt:gpu:rent"
				];
				expect(obs?.map((o) => [o.obsDate, o.value, o.availableAt])).toEqual([
					["2026-11-30", 1.5, "2026-12-01T05:00:00Z"],
					["2026-12-01", 1.6, "2026-12-02T05:00:00Z"],
					["2026-12-02", 1.7, "2026-12-03T05:00:00Z"],
				]);
			} finally {
				conns.close();
				config.close();
				state.close();
				series.close();
			}
		});
	},
);
