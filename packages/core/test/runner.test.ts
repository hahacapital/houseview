import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ALL_TOOL_SPECS,
	MAIN_ONLY_SCOPES,
	type RunSpec,
	TOOL_SPECS,
	zBriefOutput,
	zRunMeta,
} from "@houseview/protocol";
import { Ajv } from "ajv";
import { describe, expect, test } from "vitest";
import { DEFAULT_MODULES } from "../src/daemon/services.js";
import { Runner, type RunnerOptions } from "../src/runner/runner.js";
import { specForJob } from "../src/runner/spec.js";
import { OutboxDispatcher } from "../src/state/dispatch.js";
import { schedulerEnv } from "./support/scheduler-env.js";

const FIX = fileURLToPath(new URL("./fixtures/", import.meta.url));
const FAKE_CLAUDE = join(FIX, "fake-claude.mjs");
const FAKE_CODEX = join(FIX, "fake-codex.mjs");
const PLUGIN = fileURLToPath(new URL("../../../plugin", import.meta.url));
const SECRET = "hv-test-secret-0123456789";

type Env = ReturnType<typeof schedulerEnv>;

function setup(fake: Record<string, string> = {}, o: RunnerOptions = {}) {
	const e = schedulerEnv();
	const marker = join(e.home, "marker.jsonl");
	const runner = new Runner(e.svc, {
		bins: { claude: FAKE_CLAUDE, codex: FAKE_CODEX },
		pluginDir: PLUGIN,
		mcpServer: { command: "node", args: ["/nonexistent/shim.mjs"] },
		baseEnv: {
			...process.env,
			ANTHROPIC_API_KEY: "sk-ant-should-not-pass",
			OPENAI_API_KEY: "sk-openai-should-not-pass",
			FAKE_MARKER: marker,
			...fake,
		},
		passEnv: ["FAKE_MARKER", ...Object.keys(fake)],
		killGraceMs: 300,
		...o,
	});
	e.svc.runner = runner;
	const dispatcher = new OutboxDispatcher(e.state, runner.outboxHandlers);
	const markers = () =>
		existsSync(marker)
			? readFileSync(marker, "utf8")
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l))
			: [];
	return { e, runner, dispatcher, markers };
}

function spec(o: Partial<RunSpec> = {}): RunSpec {
	return {
		harness: "claude",
		skills: ["houseview", "brief"],
		prompt: "生成简报",
		scopes: ["portfolio", "news"],
		output_schema: "brief_output",
		budget_usd: 0.5,
		wall_clock_sec: 60,
		codex_token_cap: 5000,
		...o,
	};
}

function job(
	e: Env,
	kind = "brief",
	payload: unknown = { trigger: "manual", args: {} },
) {
	return e.state.enqueueJob({
		kind,
		key: `${kind}:${Math.random()}`,
		payload,
		maxAttempts: 1,
	});
}

/** Starts a run, delivers its spawn row and waits until it is recorded. */
async function run(
	t: ReturnType<typeof setup>,
	s: RunSpec = spec(),
	kind = "brief",
) {
	const j = job(t.e, kind);
	const a = t.runner.startRun(j.id, s);
	expect(a).not.toBeNull();
	await t.dispatcher.tick();
	await t.runner.idle();
	return {
		j,
		a: t.e.state.getAttempt(a?.id as string),
		attemptId: a?.id as string,
	};
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function until(f: () => boolean, ms = 5000): Promise<void> {
	const end = Date.now() + ms;
	while (!f()) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 25));
	}
}

describe("Runner (plan 6 F2)", () => {
	test("a successful run records session, cost, tokens and the output; meta.json fits zRunMeta", async () => {
		const t = setup();
		const { j, a, attemptId } = await run(t);
		expect(a).toMatchObject({
			status: "succeeded",
			sessionId: "11111111-1111-1111-1111-111111111111",
			costUsd: "0.012300",
			costEstimated: true,
			harness: "claude",
			model: "fake-model",
			tokensIn: 115,
			tokensOut: 20,
		});
		expect(a?.pid).toBeGreaterThan(0);
		expect(a?.pidStarted).not.toBeNull();
		expect(t.e.state.getJob(j.id)?.status).toBe("succeeded");
		const dir = join(t.e.home, "runs", j.id);
		const meta = zRunMeta.parse(
			JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")),
		);
		expect(meta).toMatchObject({
			job_id: j.id,
			kind: "brief",
			trigger: "manual",
			harness: "claude",
			status: "succeeded",
		});
		expect(meta.skills.map((s) => s.name)).toEqual(["houseview", "brief"]);
		expect(meta.attempts[0]).toMatchObject({
			n: 1,
			status: "succeeded",
			cost_usd: "0.012300",
			estimated: true,
			output: "output-1.json",
		});
		zBriefOutput.parse(
			JSON.parse(readFileSync(join(dir, "output-1.json"), "utf8")),
		);
		expect(existsSync(join(dir, "attempt-1.jsonl"))).toBe(true);
		// mcp.json in the work dir carries this attempt's token
		const mcp = JSON.parse(
			readFileSync(join(dir, "work-1", "mcp.json"), "utf8"),
		);
		const token: string = mcp.mcpServers.houseview.env.HOUSEVIEW_TOKEN;
		expect(token.startsWith(`hvt_${a?.tokenId}.`)).toBe(true);
		expect(mcp.mcpServers.houseview.env.HOUSEVIEW_HOME).toBe(t.e.home);
		// the run is over, so its token is dead
		expect(t.e.state.verifyToken(token)).toBeNull();
		expect(t.markers()[0].cwd).toBe(join(dir, "work-1"));
		expect(attemptId).toBe(a?.id);
	});

	test("claude args: only the scopes' tools allowed, every main-only tool and the shell denied, no API key", async () => {
		const t = setup();
		await run(t);
		const [m] = t.markers();
		const args: string[] = m.args;
		const val = (f: string) => args[args.indexOf(f) + 1] as string;
		const allowed = val("--allowedTools").split(",");
		expect(allowed.sort()).toEqual(
			TOOL_SPECS.filter((s) => s.scope === "portfolio" || s.scope === "news")
				.map((s) => `mcp__houseview__${s.name}`)
				.sort(),
		);
		const denied = val("--disallowedTools").split(",");
		for (const b of ["Bash", "Edit", "Write", "WebFetch", "WebSearch"])
			expect(denied).toContain(b);
		const mainOnly = ALL_TOOL_SPECS.filter((s) => s.mainOnly);
		expect(mainOnly.length).toBeGreaterThan(0);
		for (const s of mainOnly) {
			expect(MAIN_ONLY_SCOPES).toContain(s.scope);
			expect(denied).toContain(`mcp__houseview__${s.name}`);
			expect(allowed).not.toContain(`mcp__houseview__${s.name}`);
		}
		expect(val("--tools")).toBe("");
		expect(val("--setting-sources")).toBe("");
		expect(args).toContain("--strict-mcp-config");
		expect(val("--permission-mode")).toBe("dontAsk");
		expect(val("--max-budget-usd")).toBe("0.5");
		const schema = JSON.parse(val("--json-schema"));
		expect(schema.type).toBe("object");
		// claude's validator is a default (draft-07) Ajv: a 2020-12 schema fails to compile.
		expect(schema.$schema).toBe("http://json-schema.org/draft-07/schema#");
		expect(() => new Ajv({ strict: false }).compile(schema)).not.toThrow();
		expect(val("--append-system-prompt")).toContain("## 技能：brief");
		expect(m.env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(m.env.OPENAI_API_KEY).toBeUndefined();
		expect(m.env.HOUSEVIEW_TOKEN).toBeUndefined();
	});

	test("auth api_key: the key comes from the vault for the runner; otherwise never", async () => {
		const asked: [string, string][] = [];
		const t = setup();
		t.e.writeConfig("limits", "version: 1\nauth: api_key\n");
		(t.e.svc as { vault?: unknown }).vault = {
			secrets: {
				get: (name: string, caller: string) => {
					asked.push([name, caller]);
					return "sk-ant-from-vault";
				},
			},
			redactor: { redact: (s: string) => s, redactJson: <T>(v: T) => v },
		};
		await run(t);
		expect(asked).toEqual([["anthropic_api_key", "runner"]]);
		expect(t.markers()[0].env.ANTHROPIC_API_KEY).toBe("sk-ant-from-vault");
	});

	test("wall-clock timeout kills the whole process group; the attempt fails and its token dies", async () => {
		const pre = schedulerEnv();
		const childPid = join(pre.home, "child.pid");
		const r2 = setup({ FAKE_SLEEP_MS: "10000", FAKE_CHILD_PID: childPid });
		const j = job(r2.e);
		const a = r2.runner.startRun(j.id, spec({ wall_clock_sec: 1 }));
		await r2.dispatcher.tick();
		await until(() => existsSync(childPid));
		const grandchild = Number(readFileSync(childPid, "utf8"));
		expect(alive(grandchild)).toBe(true);
		const token = JSON.parse(
			readFileSync(join(r2.e.home, "runs", j.id, "work-1", "mcp.json"), "utf8"),
		).mcpServers.houseview.env.HOUSEVIEW_TOKEN;
		expect(r2.e.state.verifyToken(token)).not.toBeNull();
		await r2.runner.idle();
		const done = r2.e.state.getAttempt(a?.id as string);
		expect(done?.status).toBe("failed");
		expect(done?.error).toMatch(/^超时/);
		expect(done?.costUsd).toBe("0.500000"); // killed before a result: the budget
		expect(r2.e.state.verifyToken(token)).toBeNull();
		expect(r2.e.state.getJob(j.id)?.status).toBe("failed");
		await until(() => !alive(grandchild));
		// the failure is pushed (〔我定〕23: no automatic re-run)
		expect(r2.e.push.sent.map((s) => s.message.kind)).toEqual(["system"]);
		expect(r2.e.push.sent[0]?.message.body).toMatch(/超时/);
	}, 20_000);

	test("codex: tokens are metered from turn.completed; over the cap the run is killed", async () => {
		const t = setup({ FAKE_MODE: "tokens" });
		const { a } = await run(
			t,
			spec({ harness: "codex", codex_token_cap: 5000 }),
		);
		expect(a?.status).toBe("failed");
		expect(a?.error).toMatch(/Codex token 超过上限 5000/);
		expect(a?.harness).toBe("codex");
		expect(Number(a?.tokensIn)).toBeGreaterThan(5000);
		expect(a?.costUsd).not.toBeNull();
	}, 20_000);

	test("codex success: thread id is the session, cost from the price table, flags isolate it", async () => {
		const t = setup();
		const { a } = await run(t, spec({ harness: "codex" }));
		expect(a).toMatchObject({
			status: "succeeded",
			sessionId: "22222222-2222-2222-2222-222222222222",
			harness: "codex",
			costEstimated: true,
		});
		expect(a?.model).toBeTruthy();
		const m = t.markers()[0];
		const args: string[] = m.args;
		expect(args.slice(0, 2)).toEqual(["exec", "--sandbox"]);
		// the token reaches the MCP server through codex's env, never its command line
		const token: string = m.env.HOUSEVIEW_TOKEN;
		expect(token).toMatch(/\S{16,}/);
		expect(args.join(" ")).not.toContain(token);
		expect(args).toContain(
			'mcp_servers.houseview.env_vars=["HOUSEVIEW_TOKEN"]',
		);
		expect(args).toContain("--output-schema");
		expect(args).toContain("--ignore-user-config");
		for (const f of ["shell_tool", "apps", "plugins"])
			expect(args.join(" ")).toContain(`--disable ${f}`);
		const prompt = args.at(-1) as string;
		expect(prompt).toContain("## 技能：brief");
		expect(prompt.endsWith("生成简报")).toBe(true);
		const enabled = args.find((x) =>
			x.startsWith("mcp_servers.houseview.enabled_tools="),
		);
		for (const s of ALL_TOOL_SPECS.filter((x) => x.mainOnly))
			expect(enabled).not.toContain(`"${s.name}"`);
	});

	test("codex resume uses `exec resume <id>` and keeps the session", async () => {
		const t = setup();
		const { a } = await run(
			t,
			spec({
				harness: "codex",
				resume_session: "33333333-3333-3333-3333-333333333333",
			}),
		);
		expect(a?.sessionId).toBe("33333333-3333-3333-3333-333333333333");
		const args: string[] = t.markers()[0].args;
		expect(args.slice(0, 2)).toEqual(["exec", "resume"]);
		expect(args).not.toContain("-C");
	});

	test("output that misses the schema fails the attempt", async () => {
		const t = setup({ FAKE_MODE: "bad_output" });
		const { a } = await run(t);
		expect(a?.status).toBe("failed");
		expect(a?.error).toMatch(/输出不合 schema brief_output/);
	});

	test("a harness that exits non-zero fails with its stderr; a missing binary fails to start", async () => {
		const t = setup({ FAKE_MODE: "fail" });
		const { a } = await run(t);
		expect(a?.status).toBe("failed");
		expect(a?.error).toMatch(/boom/);
		const m = setup({}, { bins: { claude: "/nonexistent/claude" } });
		const { a: b } = await run(m);
		expect(b?.status).toBe("failed");
		expect(b?.error).toMatch(/启动失败/);
	});

	test("stdout and stderr files go through the redactor", async () => {
		const t = setup({ FAKE_SECRET: SECRET });
		(t.e.svc as { vault?: unknown }).vault = {
			redactor: {
				redact: (s: string) => s.replaceAll(SECRET, "[vault:k]"),
				redactJson: <T>(v: T) =>
					JSON.parse(JSON.stringify(v).replaceAll(SECRET, "[vault:k]")) as T,
			},
		};
		const { j } = await run(t);
		const dir = join(t.e.home, "runs", j.id);
		for (const f of ["attempt-1.jsonl", "attempt-1.stderr", "output-1.json"]) {
			const text = readFileSync(join(dir, f), "utf8");
			expect(text, f).not.toContain(SECRET);
			expect(text, f).toContain("[vault:k]");
		}
	});

	test("the dispatcher is not blocked while a run is in progress", async () => {
		const t = setup({ FAKE_SLEEP_MS: "3000" });
		const sent: string[] = [];
		const d = new OutboxDispatcher(t.e.state, {
			...t.runner.outboxHandlers,
			push: async (row) => {
				sent.push(row.idemKey);
			},
		});
		const j = job(t.e);
		const a = t.runner.startRun(j.id, spec());
		const t0 = Date.now();
		await d.tick(); // spawn returns at once
		expect(Date.now() - t0).toBeLessThan(2000);
		t.e.state.outboxPut("push", "p1", {});
		await d.tick();
		expect(sent).toEqual(["p1"]);
		expect(t.e.state.getAttempt(a?.id as string)?.status).toBe("running");
		await t.runner.idle();
		expect(t.e.state.getAttempt(a?.id as string)?.status).toBe("succeeded");
	}, 20_000);

	test("startJob: a brief from schedules.yaml args runs; workflow fails as not enabled", async () => {
		const t = setup();
		t.e.writeConfig("limits", "version: 1\nper_run_usd: 0.25\n");
		const b = job(t.e, "brief", {
			trigger: "schedule",
			schedule_id: "morning",
			fire: "2026-12-03T08:00:00Z",
			args: { focus: ["NVDA", "利率"], prompt_note: "简短" },
		});
		t.runner.startJob(b);
		await t.dispatcher.tick();
		await t.runner.idle();
		expect(t.e.state.getJob(b.id)?.status).toBe("succeeded");
		const args: string[] = t.markers()[0].args;
		const prompt = args[args.indexOf("-p") + 1] as string;
		expect(prompt).toContain("重点关注：NVDA、利率");
		expect(prompt).toContain("补充要求：简短");
		expect(prompt).toContain("定时任务 morning");
		expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.25");

		const w = job(t.e, "workflow", { trigger: "manual", args: {} });
		t.runner.startJob(w);
		expect(t.e.state.getJob(w.id)?.status).toBe("failed");
		expect(t.e.state.listAttempts(w.id)[0]?.error).toBe("流程未启用");
	});

	test("startJob: an event wake runs with the event description", async () => {
		const t = setup();
		const ev = job(t.e, "event_wake", {
			trigger: "event",
			event: {
				key: "move:NVDA:2026-12-03",
				type: "move",
				symbol: "NVDA",
				date: "2026-12-03",
				title: "NVDA 跌 6%",
				body: "",
				refs: [],
				prompt: "NVDA 盘中下跌 6.1%，评估对组合的影响。",
			},
		});
		t.runner.startJob(ev);
		await t.dispatcher.tick();
		await t.runner.idle();
		expect(t.e.state.getJob(ev.id)?.status).toBe("succeeded");
		const args: string[] = t.markers()[0].args;
		expect(args[args.indexOf("-p") + 1]).toContain("NVDA 盘中下跌 6.1%");
		expect(args[args.indexOf("--append-system-prompt") + 1]).toContain(
			"## 技能：event-impact",
		);
		// an event without a description fails without running anything
		const bad = job(t.e, "event_wake", { trigger: "event" });
		t.runner.startJob(bad);
		expect(t.e.state.getJob(bad.id)?.status).toBe("failed");
		expect(t.markers()).toHaveLength(1);
	});

	test("a failed event wake still pushes the event in the fixed format, plus a failure note", async () => {
		const t = setup({ FAKE_MODE: "fail" });
		const ev = job(t.e, "event_wake", {
			trigger: "event",
			event: {
				key: "move:NVDA:2026-12-03",
				type: "move",
				symbol: "NVDA",
				date: "2026-12-03",
				title: "NVDA 跌 6%",
				body: "盘中",
				refs: [],
				prompt: "NVDA 盘中下跌 6%。",
			},
		});
		t.runner.startJob(ev);
		await t.dispatcher.tick();
		await t.runner.idle();
		expect(t.e.state.getJob(ev.id)?.status).toBe("failed");
		expect(
			t.e.push.sent.map((p) => [p.message.kind, p.key, p.o?.countsTowardCap]),
		).toEqual([
			["event", "event:move:NVDA:2026-12-03", true],
			["system", `run-failed:${ev.id}`, undefined],
		]);
	});

	test("a spec asking for a main-only scope is refused before any token is issued", () => {
		const t = setup();
		const j = job(t.e);
		const a = t.runner.startRun(j.id, spec({ scopes: ["config" as never] }));
		expect(a).toBeNull();
		expect(t.e.state.getJob(j.id)?.status).toBe("failed");
		expect(t.e.state.listAttempts(j.id)[0]?.error).toMatch(/运行参数不合法/);
	});

	test("an overlong prompt is refused with a Chinese error, not zod's", () => {
		const t = setup();
		const j = job(t.e);
		const a = t.runner.startRun(j.id, spec({ prompt: "长".repeat(20_001) }));
		expect(a).toBeNull();
		expect(t.e.state.getJob(j.id)?.status).toBe("failed");
		expect(t.e.state.listAttempts(j.id)[0]?.error).toBe(
			"提示词有 20001 字，超过无人值守运行的上限 20000 字，没有启动",
		);
	});

	test("an event wake whose event text runs past the cap gets the same Chinese error", () => {
		const t = setup();
		const ev = t.e.state.enqueueJob({
			kind: "event_wake",
			key: "event:long",
			payload: { event: { prompt: "长".repeat(20_001) } },
		});
		expect(() =>
			specForJob(ev, {
				harness: "claude",
				limits: {
					per_run_usd: 1,
					wall_clock_min: 10,
					codex_tokens_per_run: 100_000,
				},
			}),
		).toThrow(/^提示词有 \d+ 字，超过无人值守运行的上限 20000 字，没有启动$/);
	});

	test("a failed startup self-check stops every run before a token is issued", () => {
		const t = setup();
		t.e.svc.runtime.selfcheck = {
			ok: false,
			at: "2026-12-03T07:00:00Z",
			checks: [],
		};
		const j = job(t.e);
		expect(t.runner.startRun(j.id, spec())).toBeNull();
		expect(t.e.state.getJob(j.id)?.status).toBe("failed");
		expect(t.e.state.listAttempts(j.id)[0]?.error).toMatch(
			/开工安全自检没有通过/,
		);
		expect(
			t.e.state.outboxByIdem(`spawn:${t.e.state.listAttempts(j.id)[0]?.id}`),
		).toBeFalsy();
	});

	test("a spawn row whose token was lost (daemon restarted) fails instead of starting", async () => {
		const t = setup();
		const j = job(t.e);
		t.runner.startRun(j.id, spec());
		const fresh = new Runner(t.e.svc, { bins: { claude: FAKE_CLAUDE } });
		await new OutboxDispatcher(t.e.state, fresh.outboxHandlers).tick();
		const [a] = t.e.state.listAttempts(j.id);
		expect(a?.status).toBe("failed");
		expect(a?.error).toMatch(/令牌/);
		expect(t.markers()).toHaveLength(0);
	});

	test("close() kills running runs and records them as failed", async () => {
		const t = setup({ FAKE_SLEEP_MS: "10000" });
		const j = job(t.e);
		const a = t.runner.startRun(j.id, spec());
		await t.dispatcher.tick();
		await until(
			() => t.runner.running().length === 1 && t.markers().length === 1,
		);
		await t.runner.close();
		const done = t.e.state.getAttempt(a?.id as string);
		expect(done?.status).toBe("failed");
		expect(done?.error).toMatch(/daemon 停止/);
	}, 20_000);

	test("the production daemon registers the runner", () => {
		expect(typeof DEFAULT_MODULES.runner).toBe("function");
	});
});
