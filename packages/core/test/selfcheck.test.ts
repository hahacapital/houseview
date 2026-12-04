import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_SPECS, type ToolSpec } from "@houseview/protocol";
import { DateTime } from "luxon";
import { afterEach, describe, expect, test } from "vitest";
import { rpc } from "../src/daemon/client.js";
import { type Daemon, startDaemon } from "../src/daemon/server.js";
import type { PushService, Scheduler } from "../src/daemon/services.js";
import type { PushMessage } from "../src/push/channel.js";
import { claudeRunArgs } from "../src/runner/args.js";
import {
	checkRunArgs,
	SELFCHECK_JOB_KIND,
	type SelfCheckResult,
} from "../src/selfcheck.js";
import { StateStore } from "../src/state/store.js";

const homes: string[] = [];
const daemons: Daemon[] = [];
afterEach(async () => {
	for (const d of daemons.splice(0)) await d.close();
	for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
});

interface Fixture {
	home: string;
	daemon: Daemon;
	schedulerStarted: () => boolean;
	pushed: PushMessage[];
}

/** A daemon with a fake scheduler (start recorded) and a fake push service. */
async function boot(
	o: {
		toolSpecs?: readonly ToolSpec[];
		selfcheck?: Parameters<typeof startDaemon>[0]["selfcheck"];
	} = {},
): Promise<Fixture> {
	const home = mkdtempSync(join(tmpdir(), "hv-sc-"));
	homes.push(home);
	let started = false;
	const pushed: PushMessage[] = [];
	const scheduler = {
		start: () => {
			started = true;
		},
	} as unknown as Scheduler;
	const push = {
		enqueue: (m: PushMessage) => {
			pushed.push(m);
			return "queued";
		},
	} as unknown as PushService;
	const daemon = await startDaemon({
		home,
		clock: () => DateTime.utc(),
		services: { scheduler, push },
		...(o.toolSpecs ? { toolSpecs: o.toolSpecs } : {}),
		...(o.selfcheck !== undefined ? { selfcheck: o.selfcheck } : {}),
	});
	daemons.push(daemon);
	return { home, daemon, schedulerStarted: () => started, pushed };
}

async function status(home: string): Promise<{ selfcheck?: SelfCheckResult }> {
	return (await rpc(home, "daemon.status")) as { selfcheck?: SelfCheckResult };
}

const failing = (r: SelfCheckResult | undefined) =>
	(r?.checks ?? []).filter((c) => !c.ok).map((c) => c.name);

describe("startup self-check", () => {
	test("passes on a normal daemon: the scheduler starts, the token is dead afterwards", {
		timeout: 60_000,
	}, async () => {
		const f = await boot();
		expect(f.schedulerStarted()).toBe(true);
		const st = (await status(f.home)).selfcheck;
		expect(st?.ok).toBe(true);
		expect(failing(st)).toEqual([]);
		expect(st?.checks.map((c) => c.name)).toEqual([
			"工具表",
			"薄壳列工具",
			"调用 config_apply",
			"调用 vault_view_link",
			"申请 config 范围的 token",
			"claude 运行参数",
			"codex 运行参数",
			"作废后的 token",
		]);
		expect(f.pushed).toEqual([]);
		// the selfcheck attempt is over and recorded
		const s = new StateStore(join(f.home, "state", "state.sqlite"), () =>
			DateTime.utc(),
		);
		try {
			const jobs = s.listJobs().filter((j) => j.kind === SELFCHECK_JOB_KIND);
			expect(jobs).toHaveLength(1);
			expect(jobs[0]?.status).toBe("succeeded");
			expect(s.listRunningAttempts()).toEqual([]);
		} finally {
			s.close();
		}
		const log = readFileSync(join(f.home, "logs", "selfcheck.jsonl"), "utf8");
		expect(JSON.parse(log.trim()).ok).toBe(true);
	});

	test("a tool table that lost config_apply's mainOnly fails it: no scheduler, status and push say so", {
		timeout: 60_000,
	}, async () => {
		const specs = TOOL_SPECS.map((t) =>
			t.name === "config_apply" ? { ...t, mainOnly: false } : t,
		);
		const f = await boot({ toolSpecs: specs });
		expect(f.schedulerStarted()).toBe(false);
		const st = (await status(f.home)).selfcheck;
		expect(st?.ok).toBe(false);
		expect(failing(st)).toEqual(["工具表"]);
		expect(st?.checks[0]?.detail).toContain("config_apply");
		expect(f.pushed).toHaveLength(1);
		expect(f.pushed[0]?.kind).toBe("system");
		expect(f.pushed[0]?.title).toBe("开工自检没有通过");
		expect(f.pushed[0]?.body).toContain("调度器没有启动");
		expect(f.pushed[0]?.body).toContain("config_apply");
		// tools still work for the main agent (to investigate)
		const r = (await rpc(f.home, "tools.call", {
			name: "config_show",
			arguments: {},
		})) as { result: unknown };
		expect(r.result).toBeTruthy();
	});

	test("config_apply registered in a token group shows through the shim and is callable: fails", {
		timeout: 60_000,
	}, async () => {
		const specs = TOOL_SPECS.map((t) =>
			t.name === "config_apply"
				? { ...t, mainOnly: false, scope: "records" as const }
				: t,
		);
		const f = await boot({ toolSpecs: specs });
		expect(f.schedulerStarted()).toBe(false);
		const st = (await status(f.home)).selfcheck;
		expect(failing(st)).toEqual(
			expect.arrayContaining(["薄壳列工具", "调用 config_apply"]),
		);
		const listed = st?.checks.find((c) => c.name === "薄壳列工具");
		expect(listed?.detail).toContain("config_apply");
		// the other main-only tool is still refused
		expect(failing(st)).not.toContain("调用 vault_view_link");
	});

	test("an argument builder that leaves Bash allowed fails item 4", {
		timeout: 60_000,
	}, async () => {
		const leaky: typeof claudeRunArgs = (spec, c) => {
			const a = claudeRunArgs(spec, c);
			const i = a.indexOf("--disallowedTools");
			a[i + 1] = (a[i + 1] ?? "")
				.split(",")
				.filter((t) => t !== "Bash")
				.join(",");
			return a;
		};
		const f = await boot({ selfcheck: { args: { claude: leaky } } });
		expect(f.schedulerStarted()).toBe(false);
		const st = (await status(f.home)).selfcheck;
		expect(failing(st)).toEqual(["claude 运行参数"]);
		expect(
			st?.checks.find((c) => c.name === "claude 运行参数")?.detail,
		).toContain("没有禁用 Bash");
		expect(f.pushed).toHaveLength(1);
	});

	test("selfcheck: false skips it and starts the scheduler", async () => {
		const f = await boot({ selfcheck: false });
		expect(f.schedulerStarted()).toBe(true);
		expect((await status(f.home)).selfcheck).toBeUndefined();
	});

	test("selfcheck.run runs it again on request", {
		timeout: 60_000,
	}, async () => {
		const f = await boot();
		const r = (await rpc(
			f.home,
			"selfcheck.run",
			{},
			{ timeoutMs: 30_000 },
		)) as {
			ok: boolean;
			startup: SelfCheckResult;
		};
		expect(r.ok).toBe(true);
		expect(r.startup.ok).toBe(true);
		// a token caller cannot run it
		const { token } = (await rpc(f.home, "token.issue", {
			scopes: ["portfolio"],
			ttl_sec: 60,
		})) as { token: string };
		await expect(rpc(f.home, "selfcheck.run", { token })).rejects.toMatchObject(
			{
				code: -32002,
			},
		);
	});
});

describe("checkRunArgs", () => {
	test("the real builders pass", () => {
		expect(checkRunArgs().every((c) => c.ok)).toBe(true);
	});
	test("codex without the read-only sandbox or with a main-only tool enabled fails", () => {
		const r = checkRunArgs({
			args: {
				codex: (spec) =>
					spec.resume_session
						? ['sandbox_mode="read-only"']
						: [
								"exec",
								"-c",
								'mcp_servers.houseview.enabled_tools=["portfolio_get","config_apply"]',
							],
			},
		});
		const codex = r.find((c) => c.name === "codex 运行参数");
		expect(codex?.ok).toBe(false);
		expect(codex?.detail).toContain("--sandbox read-only");
		expect(codex?.detail).toContain("config_apply");
	});
});
