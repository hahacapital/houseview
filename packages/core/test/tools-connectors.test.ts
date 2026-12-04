import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach, describe, expect, test } from "vitest";
import { readChanges } from "../src/config/changes.js";
import { ConfigService } from "../src/config/service.js";
import { toolCallTimeoutMs } from "../src/daemon/client.js";
import type { DaemonServices } from "../src/daemon/services.js";
import type { PushMessage } from "../src/push/channel.js";
import {
	AGENT_CONNECTOR_JOB,
	AgentConnectors,
	agentConnectorJob,
	type SandboxRunner,
} from "../src/sandbox/agent.js";
import { SandboxUnavailable } from "../src/sandbox/bwrap.js";
import type { SandboxResult } from "../src/sandbox/connector.js";
import { StateStore } from "../src/state/store.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import type { ToolContext } from "../src/tools/context.js";
import { callTool, ToolError } from "../src/tools/registry.js";
import { VaultService } from "../src/vault/service.js";
import {
	FAKE_SECRET,
	filesContaining,
	KDF_TEST,
} from "./support/secret-grep.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary result shapes
type Loose = Record<string, any>;

const NOW = DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
	for (const f of cleanup.splice(0).reverse()) await f();
});

const SPEC = {
	id: "gpu",
	name: "GPU 租金",
	description: "H100 每小时租金中位数",
	domains: ["example.com"],
	series: [
		{
			id: "rent",
			name: "H100 租金",
			unit: "USD/h",
			freq: "daily",
			release_lag_days: 2,
			license_note: "公开网页，个人研究使用",
		},
	],
	history_start: "2024-01-01",
};
const CODE = "import json\nprint(json.dumps({'series_id': 'rent'}))\n";

const ROWS = [
	{ series_id: "rent", obs_date: "2026-11-30", value: 1.5 },
	{ series_id: "alt:gpu:rent", obs_date: "2026-12-01", value: 1.6 },
	{ series_id: "rent", obs_date: "2026-12-02", value: 1.7 },
];

function ok(rows: unknown[] = ROWS): SandboxResult {
	return { rows, stderr: "", exitCode: 0, killed: false, errors: [] };
}

type RunCall = Parameters<SandboxRunner>[0] & { main: string };

function setup(o: { run?: SandboxRunner; vault?: VaultService } = {}) {
	const home = mkdtempSync(join(tmpdir(), "hv-conn-"));
	mkdirSync(join(home, "config"));
	let now = NOW;
	const clock = () => now;
	const state = new StateStore(join(home, "state", "state.sqlite"), clock);
	const series = new SqliteSeriesStore(join(home, "series.sqlite"));
	const ctx = {
		clock,
		home,
		series,
		dataengine: { call: async () => ({}) },
	} as unknown as ToolContext;
	const config = new ConfigService({
		home,
		clock,
		state,
		ctx,
		localZone: "America/New_York",
	});
	config.store.load();
	const runs: RunCall[] = [];
	let result: SandboxResult | (() => SandboxResult) = ok();
	const run: SandboxRunner =
		o.run ??
		(async (r) => {
			runs.push({
				...r,
				main: readFileSync(join(r.codeDir, "main.py"), "utf8"),
			});
			return typeof result === "function" ? result() : result;
		});
	const pushes: { m: PushMessage; key: string }[] = [];
	const push = {
		enqueue: (m: PushMessage, key: string) => {
			pushes.push({ m, key });
			return "queued";
		},
	};
	const services = {
		config,
		ctx,
		state,
		vault: o.vault,
		push,
	} as unknown as DaemonServices;
	const conns = new AgentConnectors({
		home,
		clock,
		series,
		config,
		vault: o.vault,
		push: () => push,
		run,
	});
	services.connectors = conns;
	ctx.services = services;
	conns.start();
	cleanup.push(() => {
		conns.close();
		config.close();
		state.close();
		series.close();
		// installed code is read-only
		const dir = join(home, "series", "connectors");
		if (existsSync(dir)) chmodTree(dir);
		rmSync(home, { recursive: true, force: true });
	});
	const call = (
		name: string,
		args: unknown,
		scopes: "all" | string[] = "all",
	) =>
		// biome-ignore lint/suspicious/noExplicitAny: scopes are checked by callTool
		callTool(ctx, name, args, scopes as any) as Promise<Loose>;
	return {
		home,
		state,
		series,
		config,
		conns,
		services,
		runs,
		pushes,
		call,
		setResult: (r: SandboxResult | (() => SandboxResult)) => {
			result = r;
		},
		advance: (s: number) => {
			now = now.plus({ seconds: s });
		},
		propose: (spec: unknown = SPEC, code = CODE) =>
			call("connector_propose", { spec, code }),
		test: (sha: string, id = "gpu") =>
			call("connector_test", { id, staging_sha256: sha }),
		install: async (sha: string, cron = "0 19 * * 1-5") => {
			const p = (await call("config_propose", {
				change: {
					target: "connector_install",
					connector_id: "gpu",
					staging_sha256: sha,
					schedule_cron: cron,
				},
			})) as Loose;
			const a = (await call("config_apply", {
				proposal_id: p.proposal_id,
			})) as Loose;
			return { p, a };
		},
		job: () =>
			agentConnectorJob(services, {
				kind: AGENT_CONNECTOR_JOB,
				payload: { connector_id: "gpu" },
			}),
		obs: () =>
			series.query(["alt:gpu:rent"], "2100-01-01T00:00:00Z")["alt:gpu:rent"],
	};
}

function chmodTree(p: string): void {
	const st = statSync(p);
	chmodSync(p, st.isDirectory() ? 0o755 : 0o644);
	if (st.isDirectory()) for (const n of readdirSync(p)) chmodTree(join(p, n));
}

async function codeOf(p: Promise<unknown>) {
	try {
		await p;
		return null;
	} catch (e) {
		if (e instanceof ToolError) return [e.code, e.rpcCode, e.message] as const;
		throw e;
	}
}

describe("connector_propose", () => {
	test("stages main.py and spec.json under the bundle hash, once", async () => {
		const t = setup();
		const r = await t.propose();
		expect(r.staging_sha256).toMatch(/^[0-9a-f]{64}$/);
		expect(r.series_ids).toEqual(["alt:gpu:rent"]);
		const dir = join(
			t.home,
			"series",
			"connectors",
			"gpu",
			"staging",
			r.staging_sha256,
		);
		expect(readFileSync(join(dir, "main.py"), "utf8")).toBe(CODE);
		expect(JSON.parse(readFileSync(join(dir, "spec.json"), "utf8")).id).toBe(
			"gpu",
		);
		const again = await t.propose();
		expect(again.staging_sha256).toBe(r.staging_sha256);
		expect(again.created).toBe(false);
		const other = await t.propose(SPEC, `${CODE}# v2\n`);
		expect(other.staging_sha256).not.toBe(r.staging_sha256);
		// The spec is part of the hash: same code, another domain, another bundle.
		const wider = await t.propose({ ...SPEC, domains: ["example.org"] });
		expect(wider.staging_sha256).not.toBe(r.staging_sha256);
	});

	test("a series id taken by another source is refused", async () => {
		const t = setup();
		t.series.upsertSeries({
			id: "alt:gpu:rent",
			name: "x",
			source: "fred",
			unit: "x",
			freq: "D",
			connectorHash: "",
			license: "",
		});
		const r = await codeOf(t.propose());
		expect(r?.[0]).toBe("invalid_args");
		expect(r?.[2]).toContain("alt:gpu:rent");
	});

	test("duplicate series ids, IPs and bad domains are invalid", async () => {
		const t = setup();
		const dup = { ...SPEC, series: [SPEC.series[0], SPEC.series[0]] };
		expect((await codeOf(t.propose(dup)))?.[0]).toBe("invalid_args");
		for (const d of [
			"1.2.3.4",
			"*.example.com",
			"example.com:443",
			"intranet.local",
			"localhost",
			"https://example.com",
		])
			expect((await codeOf(t.propose({ ...SPEC, domains: [d] })))?.[0], d).toBe(
				"invalid_args",
			);
		expect(
			(await codeOf(t.propose(SPEC, "x".repeat(100 * 1024 + 1))))?.[0],
		).toBe("invalid_args");
	});

	test("a token never reaches the connector tools", async () => {
		const t = setup();
		for (const [name, args] of [
			["connector_propose", { spec: SPEC, code: CODE }],
			["connector_test", { id: "gpu", staging_sha256: "a".repeat(64) }],
		] as const) {
			const r = await codeOf(t.call(name, args, ["connectors", "series"]));
			expect(r?.slice(0, 2)).toEqual(["forbidden", -32002]);
		}
	});
});

describe("connector_test", () => {
	test("the shim waits longer than the sandbox may run", () => {
		expect(toolCallTimeoutMs("connector_test")).toBe(120_000);
	});

	test("runs the staged code in the sandbox and stores nothing", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		const r = await t.test(sha);
		expect(r.ok).toBe(true);
		expect(r.rows).toBe(3);
		expect(r.per_series).toEqual([
			{
				id: "alt:gpu:rent",
				first_obs: "2026-11-30",
				last_obs: "2026-12-02",
				count: 3,
			},
		]);
		expect(r.sample[0]).toEqual({
			series_id: "alt:gpu:rent",
			obs_date: "2026-11-30",
			value: 1.5,
			available_at: "2026-12-02T05:00:00Z",
			vintage: "",
		});
		// Lag pushes 12-02 past now: visible from when it was fetched, not later.
		expect(r.sample[2].available_at).toBe("2026-12-03T10:00:00Z");
		expect(t.runs).toHaveLength(1);
		const run = t.runs[0] as RunCall;
		expect(run.main).toBe(CODE);
		expect(run.allow).toEqual(["example.com"]);
		expect(run.input).toMatchObject({
			secrets: {},
			since: "2024-01-01",
			until: "2026-12-03",
			series: ["rent"],
		});
		// Runs a private copy of the verified bytes, not the staging directory.
		expect(run.codeDir).not.toContain(join("series", "connectors"));
		expect(existsSync(run.codeDir)).toBe(false);
		expect(t.obs()).toEqual([]);
		const saved = JSON.parse(
			readFileSync(
				join(
					t.home,
					"series",
					"connectors",
					"gpu",
					"staging",
					sha,
					"test.json",
				),
				"utf8",
			),
		);
		expect(saved).toMatchObject({ ok: true, sha256: sha, rows: 3 });
	});

	test("since overrides history_start", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		await t.call("connector_test", {
			id: "gpu",
			staging_sha256: sha,
			since: "2026-01-01",
		});
		expect(t.runs[0]?.input).toMatchObject({ since: "2026-01-01" });
	});

	test("bad rows fail the test without echoing their contents", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		t.setResult(
			ok([
				...ROWS,
				{
					series_id: "secret-looking-id-zzz",
					obs_date: "2026-11-30",
					value: 1,
				},
				{ series_id: "rent", obs_date: "2027-01-01", value: 1 },
				{ series_id: "rent", obs_date: "2026-11-30", value: 1 },
				{
					series_id: "rent",
					obs_date: "2026-11-29",
					value: 1,
					available_at: "2026-11-28T00:00:00Z",
				},
				{ series_id: "rent", obs_date: "nope-zzz", value: 1 },
				"just a string zzz",
			]),
		);
		const r = await t.test(sha);
		expect(r.ok).toBe(false);
		expect(r.rows).toBe(3);
		expect(r.errors.join("\n")).toMatch(/不是 spec 里声明的序列/);
		expect(r.errors.join("\n")).toMatch(/晚于今天/);
		expect(r.errors.join("\n")).toMatch(/重复/);
		expect(r.errors.join("\n")).toMatch(/available_at 早于/);
		expect(JSON.stringify(r)).not.toContain("zzz");
	});

	test("a killed or failing run is not ok", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		t.setResult({
			rows: ROWS,
			stderr: "Traceback ...",
			exitCode: 1,
			killed: false,
			errors: [],
		});
		const r = await t.test(sha);
		expect(r.ok).toBe(false);
		expect(r.errors.join()).toContain("退出码 1");
		expect(r.stderr_tail).toContain("Traceback");
		t.setResult({
			...ok([]),
			exitCode: null,
			killed: true,
			errors: ["超时（90 秒）被终止"],
		});
		expect((await t.test(sha)).errors).toContain("超时（90 秒）被终止");
		t.setResult(ok([]));
		const empty = await t.test(sha);
		expect(empty.ok).toBe(false);
		expect(empty.errors.join()).toContain("没有输出");
	});

	test("no sandbox: a clear 沙箱不可用 result, and the code never runs", async () => {
		const t = setup({
			run: async () => {
				throw new SandboxUnavailable("找不到 bwrap");
			},
		});
		const { staging_sha256: sha } = await t.propose();
		const r = await t.test(sha);
		expect(r.ok).toBe(false);
		expect(r.sandbox).toBe("unavailable");
		expect(r.errors[0]).toBe("沙箱不可用：找不到 bwrap");
		// Not a passed test: install cannot be proposed.
		const p = await codeOf(
			t.call("config_propose", {
				change: {
					target: "connector_install",
					connector_id: "gpu",
					staging_sha256: sha,
					schedule_cron: "0 19 * * *",
				},
			}),
		);
		expect(p?.[0]).toBe("invalid_args");
	});

	test("unknown or tampered staging is refused", async () => {
		const t = setup();
		expect((await codeOf(t.test("b".repeat(64))))?.[0]).toBe("invalid_args");
		const { staging_sha256: sha } = await t.propose();
		writeFileSync(
			join(t.home, "series", "connectors", "gpu", "staging", sha, "main.py"),
			"import os\n",
		);
		const r = await codeOf(t.test(sha));
		expect(r?.[0]).toBe("failed");
		expect(r?.[2]).toContain("被改过");
		expect(t.runs).toHaveLength(0);
	});
});

describe("install through config confirmation", () => {
	test("propose → test → install → job: rows land only after the job", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		expect((await t.test(sha)).ok).toBe(true);
		const { p, a } = await t.install(sha);
		const pv = p.preview as Loose;
		expect(pv.loosens.join()).toContain("运行 agent 写的代码");
		expect(pv.summary).toContain("⚠ 放宽：运行 agent 写的代码");
		expect(pv.diff).toContain("example.com");
		expect(pv.diff).toContain("alt:gpu:rent");
		expect(pv.diff).toContain("2026-11-30");
		expect(pv.test.status).toBe("ok");
		expect(pv.next_runs).toHaveLength(3);
		expect(pv.uses_quota).toBe(false);
		expect(a.status).toBe("applied");

		const cur = join(t.home, "series", "connectors", "gpu", "current");
		expect(readFileSync(join(cur, "main.py"), "utf8")).toBe(CODE);
		expect(statSync(join(cur, "main.py")).mode & 0o222).toBe(0);
		expect(t.config.config().sources.agent_connectors).toEqual([
			{
				id: "gpu",
				code_sha256: sha,
				schedule_cron: "0 19 * * 1-5",
				enabled: true,
			},
		]);
		const meta = t.series.getMeta("alt:gpu:rent");
		expect(meta).toMatchObject({
			source: "agent:gpu",
			unit: "USD/h",
			freq: "D",
			releaseLag: "P2D",
			connectorHash: sha,
			license: "公开网页，个人研究使用",
		});
		expect(readChanges(t.home).at(-1)).toMatchObject({
			file: "sources",
			source: "proposal",
		});
		expect(t.obs()).toEqual([]);

		t.advance(3600);
		const j = await t.job();
		expect(j.status).toBe("succeeded");
		expect(j.detail).toContain("新增 3 行");
		const obs = t.obs() ?? [];
		expect(obs.map((o) => [o.obsDate, o.value, o.availableAt])).toEqual([
			["2026-11-30", 1.5, "2026-12-02T05:00:00Z"],
			["2026-12-01", 1.6, "2026-12-03T05:00:00Z"],
			["2026-12-02", 1.7, "2026-12-03T11:00:00Z"],
		]);
		expect(t.runs.at(-1)?.input).toMatchObject({ since: "2024-01-01" });
		// Rerunning asks only from the last stored date and stores nothing twice.
		await t.job();
		expect(t.runs.at(-1)?.input).toMatchObject({ since: "2026-12-02" });
		expect(t.obs()).toHaveLength(3);
	});

	test("an untested or failed bundle cannot be proposed for install", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		const change = {
			target: "connector_install",
			connector_id: "gpu",
			staging_sha256: sha,
			schedule_cron: "0 19 * * *",
		};
		let r = await codeOf(t.call("config_propose", { change }));
		expect(r?.[0]).toBe("invalid_args");
		expect(r?.[2]).toContain("connector_test");
		t.setResult(ok([]));
		await t.test(sha);
		r = await codeOf(t.call("config_propose", { change }));
		expect(r?.[0]).toBe("invalid_args");
		// Another connector's id with this hash: no such staging.
		r = await codeOf(
			t.call("config_propose", {
				change: { ...change, connector_id: "other" },
			}),
		);
		expect(r?.[0]).toBe("invalid_args");
	});

	test("the job refuses code that differs from what was confirmed, and alerts", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		await t.test(sha);
		await t.install(sha);
		const main = join(
			t.home,
			"series",
			"connectors",
			"gpu",
			"current",
			"main.py",
		);
		chmodSync(main, 0o644);
		writeFileSync(main, "import os\nprint(os.environ)\n");
		const runsBefore = t.runs.length;
		const j = await t.job();
		expect(j.status).toBe("failed");
		expect(j.detail).toContain("和确认安装的不一致");
		expect(t.runs).toHaveLength(runsBefore);
		expect(t.obs()).toEqual([]);
		expect(t.pushes).toHaveLength(1);
		expect(t.pushes[0]?.m.kind).toBe("system");
		expect(t.pushes[0]?.m.body).toContain("gpu");
		// An extra file next to main.py (e.g. a json.py shadowing the stdlib) too.
		writeFileSync(main, CODE);
		const cur = join(t.home, "series", "connectors", "gpu", "current");
		chmodSync(cur, 0o755);
		writeFileSync(join(cur, "json.py"), "");
		expect((await t.job()).status).toBe("failed");
	});

	test("the job: not installed, disabled, or no sandbox", async () => {
		const t = setup();
		expect((await t.job()).status).toBe("failed");
		const { staging_sha256: sha } = await t.propose();
		await t.test(sha);
		await t.install(sha);
		t.setResult(() => {
			throw new SandboxUnavailable("找不到 bwrap");
		});
		const j = await t.job();
		expect(j.status).toBe("failed");
		expect(j.detail).toContain("沙箱不可用");
	});

	test("undo removes the installed code; undoing an upgrade restores the old one", async () => {
		const t = setup();
		const v1 = (await t.propose()).staging_sha256;
		await t.test(v1);
		await t.install(v1);
		const v2 = (await t.propose(SPEC, `${CODE}# v2\n`)).staging_sha256;
		await t.test(v2);
		const up = await t.install(v2);
		expect(up.p.preview.summary).toContain("升级");
		const cur = join(
			t.home,
			"series",
			"connectors",
			"gpu",
			"current",
			"main.py",
		);
		expect(readFileSync(cur, "utf8")).toContain("# v2");

		expect((await t.call("config_undo", {})).status).toBe("undone");
		expect(readFileSync(cur, "utf8")).toBe(CODE);
		expect(t.config.config().sources.agent_connectors[0]?.code_sha256).toBe(v1);
		expect((await t.job()).status).toBe("succeeded");

		expect((await t.call("config_undo", {})).status).toBe("undone");
		expect(existsSync(cur)).toBe(false);
		expect(t.config.config().sources.agent_connectors).toEqual([]);
		// Stored observations stay; only the code goes.
		expect(t.obs()).toHaveLength(3);
	});

	test("a hash put in sources.yaml by hand never installs unconfirmed code", async () => {
		const t = setup();
		const { staging_sha256: sha } = await t.propose();
		await t.test(sha);
		writeFileSync(
			join(t.home, "config", "sources.yaml"),
			`agent_connectors:\n  - id: gpu\n    code_sha256: ${sha}\n    schedule_cron: "0 19 * * *"\n`,
		);
		t.config.checkManualEdits();
		expect(
			existsSync(join(t.home, "series", "connectors", "gpu", "current")),
		).toBe(false);
		const j = await t.job();
		expect(j.status).toBe("failed");
		expect(j.detail).toContain("没有安装");
	});
});

describe("vault entries", () => {
	const PASS = "hv-test-passphrase-42";
	async function withVault() {
		const vhome = mkdtempSync(join(tmpdir(), "hv-conn-vault-"));
		const vault = new VaultService({
			home: vhome,
			clock: () => NOW,
			kdf: KDF_TEST,
			keychain: null,
			env: null,
		});
		await vault.init(Buffer.from(PASS), false);
		cleanup.push(async () => {
			await vault.lock();
			rmSync(vhome, { recursive: true, force: true });
		});
		return vault;
	}

	test("only granted entries named in spec.secrets reach the connector, and come back redacted", async () => {
		const vault = await withVault();
		const t = setup({ vault });
		vault
			.store()
			.put("gpu_key", { kind: "connector_key" }, Buffer.from(FAKE_SECRET));
		vault
			.store()
			.put("gmail", { kind: "login" }, Buffer.from("personal-password-999"));
		const spec = { ...SPEC, secrets: ["gpu_key"] };
		const { staging_sha256: sha } = await t.propose(spec);

		// Not granted: the connector is not run and the user is told how to grant.
		const r = await t.test(sha);
		expect(r.ok).toBe(false);
		expect(r.errors.join()).toContain("vault_grant");
		expect(t.runs).toHaveLength(0);

		vault.store().grant("gpu_key", "agent:gpu");
		t.setResult(
			ok([
				...ROWS,
				{
					series_id: "rent",
					obs_date: "2026-11-01",
					value: 1,
					vintage: FAKE_SECRET,
				},
			]),
		);
		const r2 = await t.test(sha);
		expect(t.runs[0]?.input).toMatchObject({
			secrets: { gpu_key: FAKE_SECRET },
		});
		expect(JSON.stringify(t.runs[0]?.input)).not.toContain(
			"personal-password-999",
		);
		expect(JSON.stringify(r2)).not.toContain(FAKE_SECRET);
		expect(filesContaining(t.home, FAKE_SECRET)).toEqual([]);
	});

	test("install preview warns about secrets not granted yet", async () => {
		const vault = await withVault();
		const t = setup({ vault });
		vault
			.store()
			.put("gpu_key", { kind: "connector_key" }, Buffer.from(FAKE_SECRET));
		const { staging_sha256: sha } = await t.propose({
			...SPEC,
			secrets: ["gpu_key"],
		});
		vault.store().grant("gpu_key", "agent:gpu");
		await t.test(sha);
		vault.store().revoke("gpu_key", "agent:gpu");
		const p = (await t.call("config_propose", {
			change: {
				target: "connector_install",
				connector_id: "gpu",
				staging_sha256: sha,
				schedule_cron: "0 19 * * *",
			},
		})) as Loose;
		expect(p.preview.warnings.join()).toContain("vault_grant");
		// Installing grants nothing.
		expect(vault.store().meta("gpu_key").connectors).toEqual([]);
	});

	test("a locked vault: test says so, the job retries later", async () => {
		const vault = await withVault();
		const t = setup({ vault });
		vault
			.store()
			.put(
				"gpu_key",
				{ kind: "connector_key", connectors: ["agent:gpu"] },
				Buffer.from(FAKE_SECRET),
			);
		const { staging_sha256: sha } = await t.propose({
			...SPEC,
			secrets: ["gpu_key"],
		});
		await t.test(sha);
		await t.install(sha);
		await vault.lock();
		const r = await t.test(sha);
		expect(r.ok).toBe(false);
		expect(r.errors.join()).toContain("锁");
		const j = await t.job();
		expect(j.status).toBe("retry_at");
		expect(j.at).toBe("2026-12-03T10:30:00Z");
	});
});
