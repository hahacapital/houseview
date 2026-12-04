import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	AGENT_CONNECTOR_JOB,
	AgentConnectors,
	type SandboxRunner,
} from "../src/sandbox/agent.js";
import type { SandboxResult } from "../src/sandbox/connector.js";
import { callTool } from "../src/tools/registry.js";
import { VaultService } from "../src/vault/service.js";
import { schedulerEnv } from "./support/scheduler-env.js";
import { FAKE_SECRET, KDF_TEST } from "./support/secret-grep.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary result shapes
type Loose = Record<string, any>;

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
const PASS = "hv-test-passphrase-42";

const ok = (): SandboxResult => ({
	rows: [{ series_id: "rent", obs_date: "2026-11-30", value: 1.5 }],
	stderr: "",
	exitCode: 0,
	killed: false,
	errors: [],
});

function chmodTree(p: string): void {
	const st = statSync(p);
	chmodSync(p, st.isDirectory() ? 0o755 : 0o644);
	if (st.isDirectory()) for (const n of readdirSync(p)) chmodTree(join(p, n));
}

/** schedulerEnv plus the connectors module (fake sandbox) and optionally a vault. */
async function env(o: { vault?: boolean } = {}) {
	const e = schedulerEnv({ start: "2026-12-03T07:00:00Z" });
	let vault: VaultService | undefined;
	let vhome: string | undefined;
	if (o.vault) {
		vhome = mkdtempSync(join(tmpdir(), "hv-sched-vault-"));
		vault = new VaultService({
			home: vhome,
			clock: e.now,
			kdf: KDF_TEST,
			keychain: null,
			env: null,
		});
		await vault.init(Buffer.from(PASS), false);
		e.svc.vault = vault;
	}
	let runs = 0;
	const run: SandboxRunner = async () => {
		runs++;
		return ok();
	};
	const conns = new AgentConnectors({
		home: e.home,
		clock: e.now,
		series: e.ctx.series,
		config: e.config,
		vault,
		push: () => undefined,
		run,
	});
	e.svc.connectors = conns;
	conns.start();
	const call = (name: string, args: unknown) =>
		// biome-ignore lint/suspicious/noExplicitAny: scopes are checked by callTool
		callTool(e.ctx, name, args, "all" as any) as Promise<Loose>;
	const confirm = async (change: unknown) => {
		const p = await call("config_propose", { change });
		return call("config_apply", { proposal_id: p.proposal_id });
	};
	const stage = async (spec: unknown = SPEC) => {
		const { staging_sha256: sha } = conns.propose(
			spec as Parameters<AgentConnectors["propose"]>[0],
			CODE,
		);
		expect((await conns.test("gpu", sha)).ok).toBe(true);
		return sha;
	};
	const install = (sha: string, cron: string) =>
		confirm({
			target: "connector_install",
			connector_id: "gpu",
			staging_sha256: sha,
			schedule_cron: cron,
		});
	const tasks = () => e.scheduler.tasks().map((t) => [t.id, t.cron, t.tz]);
	const connJobs = () =>
		e.state.listJobs().filter((j) => j.kind === AGENT_CONNECTOR_JOB);
	return {
		...e,
		conns,
		vault,
		call,
		confirm,
		stage,
		install,
		tasks,
		connJobs,
		runs: () => runs,
		async dispose() {
			conns.close();
			if (vault) await vault.lock();
			if (vhome) rmSync(vhome, { recursive: true, force: true });
			chmodTree(join(e.home, "series"));
		},
	};
}

test("an installed connector runs on its schedule_cron, once per fire", async () => {
	const e = await env();
	try {
		e.scheduler.tick(); // marks the first tick
		const sha = await e.stage();
		await e.install(sha, "0 19 * * *");
		expect(e.tasks()).toContainEqual(["conn:gpu", "0 19 * * *", "UTC"]);

		e.at("2026-12-03T18:59:00Z");
		await e.scheduler.step();
		expect(e.connJobs()).toEqual([]);

		e.at("2026-12-03T19:00:20Z");
		await e.scheduler.step();
		await e.scheduler.step();
		const jobs = e.connJobs();
		expect(jobs.map((j) => [j.key, j.status])).toEqual([
			["conn:gpu@2026-12-03T19:00:00Z", "succeeded"],
		]);
		expect(jobs[0]?.payload).toEqual({
			fire: "2026-12-03T19:00:00Z",
			args: { connector_id: "gpu" },
		});
		expect(e.runs()).toBe(2); // connector_test, then the scheduled run
		expect(
			e.ctx.series.query(["alt:gpu:rent"], "2100-01-01T00:00:00Z")[
				"alt:gpu:rent"
			],
		).toHaveLength(1);
	} finally {
		await e.dispose();
	}
});

test("the connector cron runs in the schedules zone", async () => {
	const e = await env();
	try {
		e.writeConfig("schedules", "timezone: Asia/Shanghai\n");
		const sha = await e.stage();
		await e.install(sha, "0 19 * * *");
		expect(e.tasks()).toContainEqual([
			"conn:gpu",
			"0 19 * * *",
			"Asia/Shanghai",
		]);
		e.scheduler.tick();
		e.at("2026-12-03T11:00:30Z"); // 19:00 in Shanghai
		expect(e.scheduler.tick()).toBe(1);
		expect(e.claim("schedule").map((r) => r.eventKey)).toEqual([
			"conn:gpu@2026-12-03T11:00:00Z",
		]);
	} finally {
		await e.dispose();
	}
});

test("install adds the task from that moment; uninstall removes it", async () => {
	const e = await env();
	try {
		e.scheduler.tick();
		const sha = await e.stage();
		e.at("2026-12-03T19:30:00Z");
		// Installed at 19:30: the 19:00 fire before it never runs.
		await e.install(sha, "0 19 * * *");
		expect(e.tasks().map((t) => t[0])).toContain("conn:gpu");
		e.at("2026-12-03T19:31:00Z");
		expect(e.scheduler.tick()).toBe(0);

		await e.confirm({
			target: "sources.agent_connectors",
			op: "remove",
			id: "gpu",
		});
		expect(e.tasks().map((t) => t[0])).not.toContain("conn:gpu");
		e.at("2026-12-04T19:00:30Z");
		e.scheduler.tick();
		expect(
			e.claim("schedule").filter((r) => r.eventKey.startsWith("conn:")),
		).toEqual([]);
	} finally {
		await e.dispose();
	}
});

test("a disabled connector has no task", async () => {
	const e = await env();
	try {
		const sha = await e.stage();
		await e.install(sha, "0 19 * * *");
		await e.confirm({
			target: "sources.agent_connectors",
			op: "upsert",
			item: {
				id: "gpu",
				code_sha256: sha,
				schedule_cron: "0 19 * * *",
				enabled: false,
			},
		});
		expect(e.tasks().map((t) => t[0])).not.toContain("conn:gpu");
	} finally {
		await e.dispose();
	}
});

test("a changed cron starts over from the change, on the new cron", async () => {
	const e = await env();
	try {
		e.scheduler.tick();
		const sha = await e.stage();
		await e.install(sha, "0 19 * * *");
		e.at("2026-12-03T18:00:00Z");
		e.scheduler.tick();
		e.at("2026-12-03T20:30:00Z");
		// Changed to 20:00 at 20:30, before the scheduler saw 19:00 or 20:00:
		// neither the old cron's fire nor the new one's before the change runs.
		await e.install(sha, "0 20 * * *");
		e.at("2026-12-03T20:31:00Z");
		expect(e.scheduler.tick()).toBe(0);
		e.at("2026-12-04T19:00:30Z");
		expect(e.scheduler.tick()).toBe(0);
		e.at("2026-12-04T20:00:30Z");
		expect(e.scheduler.tick()).toBe(1);
		expect(e.claim("schedule").map((r) => r.eventKey)).toEqual([
			"conn:gpu@2026-12-04T20:00:00Z",
		]);
	} finally {
		await e.dispose();
	}
});

test("after downtime only the latest fire is caught up, within a day", async () => {
	const e = await env();
	const connKeys = () =>
		e
			.claim("schedule")
			.map((r) => r.eventKey)
			.filter((k) => k.startsWith("conn:"));
	try {
		e.scheduler.tick();
		const sha = await e.stage();
		await e.install(sha, "0 19 * * *");
		e.at("2026-12-03T12:00:00Z");
		e.scheduler.tick();
		e.at("2026-12-06T21:00:00Z"); // down for 3 days
		e.scheduler.tick();
		expect(connKeys()).toEqual(["conn:gpu@2026-12-06T19:00:00Z"]);
		expect(
			e.logLines().some((l) => l.task === "conn:gpu" && l.missed === 3),
		).toBe(true);

		// Weekly (Mondays 19:00), back more than a day after a missed fire:
		// nothing is caught up, the next Monday runs as usual.
		await e.install(sha, "0 19 * * 1");
		e.at("2026-12-08T20:00:00Z");
		e.scheduler.tick();
		expect(connKeys()).toEqual([]);
		e.at("2026-12-14T19:00:10Z");
		e.scheduler.tick();
		expect(connKeys()).toEqual(["conn:gpu@2026-12-14T19:00:00Z"]);
	} finally {
		await e.dispose();
	}
});

test("a connector needing secrets waits for the vault; one that does not runs", async () => {
	const e = await env({ vault: true });
	const vault = e.vault as VaultService;
	try {
		vault
			.store()
			.put(
				"gpu_key",
				{ kind: "connector_key", connectors: ["agent:gpu"] },
				Buffer.from(FAKE_SECRET),
			);
		e.scheduler.tick();
		const sha = await e.stage({ ...SPEC, secrets: ["gpu_key"] });
		await e.install(sha, "0 19 * * *");
		await vault.lock();

		e.at("2026-12-03T19:00:20Z");
		await e.scheduler.step();
		await e.scheduler.step();
		const [job] = e.connJobs();
		expect(job?.status).toBe("queued");
		expect(e.state.listAttempts(job?.id as string)).toEqual([]);
		expect(e.logLines().some((l) => String(l.note).includes("Vault"))).toBe(
			true,
		);

		await vault.unlock(Buffer.from(PASS), false);
		await waitFor(() => e.connJobs()[0]?.status === "succeeded");
		expect(e.state.listAttempts(job?.id as string)).toHaveLength(1);

		// Without secrets: runs even while the vault is locked.
		const plain = await e.stage();
		await e.install(plain, "0 19 * * *");
		await vault.lock();
		e.at("2026-12-04T19:00:20Z");
		await e.scheduler.step();
		await e.scheduler.step();
		expect(
			e.connJobs().find((j) => j.key === "conn:gpu@2026-12-04T19:00:00Z")
				?.status,
		).toBe("succeeded");
	} finally {
		await e.dispose();
	}
});

test("an invalid cron skips that connector, logged once; others still run", async () => {
	const e = await env();
	try {
		const sha = await e.stage();
		await e.install(sha, "0 19 * * *");
		// A cron that got past validation (e.g. a stricter parser later).
		const cfg = e.config.config();
		const bad = {
			...cfg,
			sources: {
				...cfg.sources,
				agent_connectors: [
					{ ...cfg.sources.agent_connectors[0], schedule_cron: "61 25 * * *" },
				],
			},
		} as typeof cfg;
		const ids = () => e.scheduler.tasks(bad).map((t) => t.id);
		expect(ids()).not.toContain("conn:gpu");
		expect(ids()).toContain("sys:daily_chain");
		ids();
		const logged = e
			.logLines()
			.filter((l) => l.task === "conn:gpu" && String(l.error).includes("cron"));
		expect(logged).toHaveLength(1);
	} finally {
		await e.dispose();
	}
});

test("jobs.run of sync.agent_connector takes connector_id in args", async () => {
	const e = await env();
	try {
		const sha = await e.stage();
		await e.install(sha, "0 19 * * *");
		const r = await e.scheduler.runNow(AGENT_CONNECTOR_JOB, {
			connector_id: "gpu",
		});
		expect(r.status).toBe("succeeded");
	} finally {
		await e.dispose();
	}
});

async function waitFor(cond: () => boolean, ms = 2000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 5));
	}
}
