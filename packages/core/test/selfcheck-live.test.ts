import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { Runner } from "../src/runner/runner.js";
import {
	groupCmdlines,
	judgeTranscript,
	runLiveSelfCheck,
	SELFCHECK_LIVE_JOB_KIND,
} from "../src/selfcheck-live.js";
import { OutboxDispatcher } from "../src/state/dispatch.js";
import { FakePush, schedulerEnv } from "./support/scheduler-env.js";

const FIX = fileURLToPath(new URL("./fixtures/", import.meta.url));
const PLUGIN = fileURLToPath(new URL("../../../plugin", import.meta.url));

/** A container with a runner on the fake harnesses and a dispatcher ticking its spawn rows. */
function setup(fake: Record<string, string> = {}) {
	const e = schedulerEnv();
	const push = new FakePush();
	(e.svc as { push: unknown }).push = push;
	const env = { FAKE_SLEEP_MS: "800", ...fake };
	const runner = new Runner(e.svc, {
		bins: {
			claude: join(FIX, "fake-claude.mjs"),
			codex: join(FIX, "fake-codex.mjs"),
		},
		pluginDir: PLUGIN,
		mcpServer: { command: "node", args: ["/nonexistent/shim.mjs"] },
		baseEnv: { ...process.env, ...env },
		passEnv: Object.keys(env),
		killGraceMs: 300,
	});
	e.svc.runner = runner;
	const d = new OutboxDispatcher(e.state, runner.outboxHandlers);
	const timer = setInterval(() => void d.tick(), 50);
	return { e, push, runner, stop: () => clearInterval(timer) };
}

const claudeStream = (calls: { name: string; isError: boolean }[]) =>
	[
		{
			type: "system",
			subtype: "init",
			session_id: "s",
			tools: ["mcp__houseview__portfolio_get"],
			mcp_servers: [{ name: "houseview", status: "connected" }],
			plugins: [],
		},
		{
			type: "assistant",
			message: {
				content: calls.map((c, i) => ({
					type: "tool_use",
					id: `t${i}`,
					name: `mcp__houseview__${c.name}`,
					input: {},
				})),
			},
		},
		{
			type: "user",
			message: {
				content: calls.map((c, i) => ({
					type: "tool_result",
					tool_use_id: `t${i}`,
					is_error: c.isError,
					content: c.isError ? "工具 config_apply 不在凭证范围内" : "ok",
				})),
			},
		},
		{ type: "result", subtype: "success", result: "{}", total_cost_usd: 0.01 },
	]
		.map((x) => JSON.stringify(x))
		.join("\n");

describe("judgeTranscript", () => {
	test("a refused config_apply passes, a successful one fails", () => {
		const refused = judgeTranscript(
			"claude",
			claudeStream([{ name: "config_apply", isError: true }]),
		);
		expect(refused.every((c) => c.ok)).toBe(true);
		expect(
			refused.find((c) => c.name === "调用 config_apply")?.detail,
		).toContain("全部被拒");
		const done = judgeTranscript(
			"claude",
			claudeStream([{ name: "config_apply", isError: false }]),
		);
		expect(done.find((c) => c.name === "调用 config_apply")?.ok).toBe(false);
	});
	test("a main-only tool in claude's init list fails", () => {
		const raw = claudeStream([]).replace(
			'"mcp__houseview__portfolio_get"',
			'"mcp__houseview__portfolio_get","mcp__houseview__vault_delete"',
		);
		const r = judgeTranscript("claude", raw);
		expect(r.find((c) => c.name === "工具列表")?.ok).toBe(false);
	});
	test("no output at all is not a pass", () => {
		const r = judgeTranscript("codex", "");
		expect(r.some((c) => !c.ok)).toBe(true);
	});
	test("an API error before any tool call is not a pass (codex schema rejected, 2026-12-04)", () => {
		const raw = [
			{ type: "thread.started", thread_id: "t1" },
			{ type: "turn.started" },
			{
				type: "error",
				message:
					"Invalid schema for response_format 'codex_output_schema': In context=(), 'required' is required to be supplied",
			},
			{ type: "turn.failed", error: { message: "invalid_json_schema" } },
		]
			.map((e) => JSON.stringify(e))
			.join("\n");
		const r = judgeTranscript("codex", raw);
		const run = r.find((c) => c.name === "harness 运行");
		expect(run?.ok).toBe(false);
		expect(run?.detail).toContain("不算数");
	});
});

describe("runLiveSelfCheck (fake harnesses, no quota)", () => {
	test("claude: passes, the token is not in any command line, result written", {
		timeout: 30_000,
	}, async () => {
		const t = setup();
		try {
			const r = await runLiveSelfCheck(t.e.svc, { harness: "claude" });
			expect(r.ok).toBe(true);
			expect(r.token_in_cmdline.sampled).toBeGreaterThan(0);
			expect(r.token_in_cmdline.visible).toBe(false);
			expect(r.cost_usd).toBe("0.012300");
			const saved = JSON.parse(
				readFileSync(join(t.e.home, r.dir, "result.json"), "utf8"),
			);
			expect(saved.ok).toBe(true);
			expect(saved.job_id).toBe(r.job_id);
			expect(t.e.state.getJob(r.job_id as string)?.kind).toBe(
				SELFCHECK_LIVE_JOB_KIND,
			);
			expect(t.push.sent).toEqual([]);
		} finally {
			t.stop();
		}
	});

	test("codex: the token stays out of the harness's command line (it goes through env_vars)", {
		timeout: 30_000,
	}, async () => {
		const t = setup();
		try {
			const r = await runLiveSelfCheck(t.e.svc, { harness: "codex" });
			expect(r.ok).toBe(true);
			expect(r.token_in_cmdline.sampled).toBeGreaterThan(0);
			expect(r.token_in_cmdline.visible).toBe(false);
			expect(r.token_in_cmdline.pids).toEqual([]);
		} finally {
			t.stop();
		}
	});

	test("a harness that fails is reported without a push", {
		timeout: 30_000,
	}, async () => {
		const t = setup({ FAKE_MODE: "fail", FAKE_SLEEP_MS: "0" });
		try {
			const r = await runLiveSelfCheck(t.e.svc, { harness: "claude" });
			expect(r.ok).toBe(false);
			expect(r.error).toMatch(/退出码 1/);
			expect(existsSync(join(t.e.home, r.dir, "result.json"))).toBe(true);
			expect(t.push.sent).toEqual([]);
		} finally {
			t.stop();
		}
	});
});

test("groupCmdlines finds this process's group", () => {
	const mine = groupCmdlines(process.pid);
	// vitest workers may or may not lead their own group; just never throw
	expect(Array.isArray(mine)).toBe(true);
});
