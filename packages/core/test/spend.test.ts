import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	makeRef,
	type Num,
	parseRef,
	type RunSpec,
	zLimitsFile,
	zRunMeta,
} from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { Runner, type RunnerOptions } from "../src/runner/runner.js";
import { harnessFor } from "../src/runner/spec.js";
import { monthWindow, spentThisMonth } from "../src/runner/spend.js";
import { OutboxDispatcher } from "../src/state/dispatch.js";
import { resolveRef } from "../src/tools/refs.js";
import { callTool, ToolError } from "../src/tools/registry.js";
import { schedulerEnv } from "./support/scheduler-env.js";

const FIX = fileURLToPath(new URL("./fixtures/", import.meta.url));
const PLUGIN = fileURLToPath(new URL("../../../plugin", import.meta.url));

type Env = ReturnType<typeof schedulerEnv>;
// biome-ignore lint/suspicious/noExplicitAny: loose tool results in tests
type Loose = Record<string, any>;

function setup(
	files: Record<string, string> = {},
	o: RunnerOptions = {},
	start = "2026-12-03T07:00:00Z",
) {
	const e = schedulerEnv({ files, start });
	const marker = join(e.home, "marker.jsonl");
	const runner = new Runner(e.svc, {
		bins: {
			claude: join(FIX, "fake-claude.mjs"),
			codex: join(FIX, "fake-codex.mjs"),
		},
		pluginDir: PLUGIN,
		mcpServer: { command: "node", args: ["/nonexistent/shim.mjs"] },
		baseEnv: { ...process.env, FAKE_MARKER: marker },
		passEnv: ["FAKE_MARKER", "FAKE_COST"],
		killGraceMs: 300,
		...o,
	});
	e.svc.runner = runner;
	const dispatcher = new OutboxDispatcher(e.state, runner.outboxHandlers);
	const markers = (): Loose[] => {
		try {
			return readFileSync(marker, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
		} catch {
			return [];
		}
	};
	return { e, runner, dispatcher, markers };
}

function spec(o: Partial<RunSpec> = {}): RunSpec {
	return {
		harness: "claude",
		skills: ["houseview", "brief"],
		prompt: "生成简报",
		scopes: ["portfolio", "news"],
		output_schema: "brief_output",
		budget_usd: 1,
		wall_clock_sec: 60,
		codex_token_cap: 5000,
		...o,
	};
}

let seq = 0;
function job(e: Env, kind = "brief", payload: unknown = { trigger: "manual" }) {
	return e.state.enqueueJob({
		kind,
		key: `${kind}:${++seq}`,
		payload,
		maxAttempts: 1,
	});
}

/** A finished attempt of a `kind` job that cost `usd`, ended at the env's current time. */
function spent(
	e: Env,
	usd: string,
	o: { kind?: string; harness?: string; status?: "succeeded" | "failed" } = {},
) {
	const j = job(e, o.kind ?? "brief");
	const { attempt } = e.state.startAttempt(j.id, {
		scopes: ["portfolio"],
		ttlSec: 600,
	});
	e.state.finishAttempt(attempt.id, {
		status: o.status ?? "succeeded",
		costUsd: usd,
		harness: o.harness ?? "claude",
		costEstimated: true,
	});
	return j;
}

describe("monthly cap (plan 6 F3)", () => {
	test("29.5 spent of 30, budget 1: not started, one system push a day", async () => {
		const t = setup();
		spent(t.e, "20", { status: "succeeded" });
		spent(t.e, "9.5", { status: "failed" }); // failed runs count too
		expect(spentThisMonth(t.e.state, "UTC", t.e.now()).toFixed(2)).toBe(
			"29.50",
		);

		const j1 = job(t.e);
		expect(t.runner.startRun(j1.id, spec())).toBeNull();
		expect(t.e.state.getJob(j1.id)?.status).toBe("failed");
		const a1 = t.e.state.listAttempts(j1.id);
		expect(a1).toHaveLength(1);
		expect(a1[0]?.error).toMatch(/^本月花费已到上限/);
		expect(a1[0]?.costUsd).toBeNull();
		await t.dispatcher.tick();
		expect(t.markers()).toEqual([]); // no process
		const sys = () => t.e.push.sent.filter((s) => s.message.kind === "system");
		expect(sys()).toHaveLength(1);
		expect(sys()[0]?.message.title).toBe("本月花费已到上限");
		expect(sys()[0]?.key).toBe("spend-cap:2026-12-03");

		// same day: refused again, no second push
		t.e.at("2026-12-03T20:00:00Z");
		const j2 = job(t.e);
		expect(t.runner.startRun(j2.id, spec())).toBeNull();
		expect(t.e.state.getJob(j2.id)?.status).toBe("failed");
		expect(sys()).toHaveLength(1);

		// the next day says it once more
		t.e.at("2026-12-04T08:00:00Z");
		expect(t.runner.startRun(job(t.e).id, spec())).toBeNull();
		expect(sys()).toHaveLength(2);

		// a smaller budget still fits under the cap
		const j3 = job(t.e);
		expect(t.runner.startRun(j3.id, spec({ budget_usd: 0.4 }))).not.toBeNull();
		await t.dispatcher.tick();
		await t.runner.idle();
		expect(t.e.state.getJob(j3.id)?.status).toBe("succeeded");
	});

	test("a capped event wake still delivers its event in the fixed format", () => {
		const t = setup();
		spent(t.e, "30");
		const hit = {
			key: "move:AAPL:2026-12-03:down",
			title: "AAPL 跌 6%",
			body: "盘中跌 6%",
			prompt: "AAPL 跌了",
			refs: [],
		};
		const j = job(t.e, "event_wake", { trigger: "event", event: hit });
		t.runner.startJob(t.e.state.getJob(j.id) as never);
		expect(t.e.state.getJob(j.id)?.status).toBe("failed");
		const kinds = t.e.push.sent.map((s) => [s.message.kind, s.key]);
		expect(kinds).toContainEqual(["event", "event:move:AAPL:2026-12-03:down"]);
		expect(kinds).toContainEqual(["system", "spend-cap:2026-12-03"]);
		// not also a "run failed" message per job
		expect(kinds.filter(([k]) => k === "system")).toHaveLength(1);
	});

	test("runs still going count with their budget", async () => {
		const t = setup({}, {}, "2026-12-03T07:00:00Z");
		spent(t.e, "28.6");
		const first = job(t.e);
		expect(t.runner.startRun(first.id, spec({ budget_usd: 1 }))).not.toBeNull();
		// 28.6 + 1 reserved + 1 > 30
		const second = job(t.e);
		expect(t.runner.startRun(second.id, spec({ budget_usd: 1 }))).toBeNull();
		expect(t.e.state.listAttempts(second.id)[0]?.error).toContain(
			"运行中的预留 $1.00",
		);
		await t.dispatcher.tick();
		await t.runner.idle();
	});

	test("last month's spend does not count; the month is the schedules zone's", () => {
		const t = setup({ schedules: "timezone: Asia/Shanghai\n" });
		t.e.at("2026-11-30T15:00:00Z"); // 23:00 on Nov 30 in Shanghai
		spent(t.e, "29.5");
		t.e.at("2026-11-30T17:00:00Z"); // 01:00 on Dec 1 in Shanghai
		spent(t.e, "2");
		t.e.at("2026-12-03T07:00:00Z");
		expect(
			spentThisMonth(t.e.state, "Asia/Shanghai", t.e.now()).toFixed(2),
		).toBe("2.00");
		expect(spentThisMonth(t.e.state, "UTC", t.e.now()).toFixed(2)).toBe("0.00");
		const j = job(t.e);
		expect(t.runner.startRun(j.id, spec())).not.toBeNull();
		expect(monthWindow("2026-12", "Asia/Shanghai")).toEqual({
			from: "2026-11-30T16:00:00Z",
			to: "2026-12-31T16:00:00Z",
		});
	});
});

describe("per-run limits (plan 6 F3)", () => {
	test("per_run_usd 0.5 and wall_clock_min 1 bound what claude is given", async () => {
		const t = setup({ limits: "per_run_usd: 0.5\nwall_clock_min: 1\n" });
		const j = job(t.e);
		const a = t.runner.startRun(
			j.id,
			spec({ budget_usd: 3, wall_clock_sec: 3600 }),
		);
		expect(a).not.toBeNull();
		await t.dispatcher.tick();
		await t.runner.idle();
		const args: string[] = t.markers()[0]?.args;
		expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.5");
		const row = t.e.state.outboxByIdem(`spawn:${a?.id}`);
		expect(row?.payload).toMatchObject({
			spec: { budget_usd: 0.5, wall_clock_sec: 60 },
		});
	});

	test("a cost over the budget is recorded as is and flagged over_budget", async () => {
		const t = setup({ limits: "per_run_usd: 0.5\n" });
		t.runner = new Runner(t.e.svc, {
			bins: { claude: join(FIX, "fake-claude.mjs") },
			pluginDir: PLUGIN,
			mcpServer: { command: "node", args: ["/nonexistent/shim.mjs"] },
			baseEnv: { ...process.env, FAKE_COST: "0.73" },
			passEnv: ["FAKE_COST"],
		});
		const dispatcher = new OutboxDispatcher(t.e.state, t.runner.outboxHandlers);
		const j = job(t.e);
		const a = t.runner.startRun(j.id, spec());
		await dispatcher.tick();
		await t.runner.idle();
		expect(t.e.state.getAttempt(a?.id as string)?.costUsd).toBe("0.730000");
		const meta = zRunMeta.parse(
			JSON.parse(
				readFileSync(join(t.e.home, "runs", j.id, "meta.json"), "utf8"),
			),
		);
		expect(meta.attempts[0]?.over_budget).toBe(true);
		expect(spentThisMonth(t.e.state, "UTC", t.e.now()).toFixed(2)).toBe("0.73");
	});
});

describe("harness and model from limits.yaml", () => {
	test("an old limits.yaml still loads; harness defaults to claude, model unset", () => {
		const l = zLimitsFile.parse({ per_run_usd: 2, monthly_usd: 50 });
		expect(l.harness).toBe("claude");
		expect(l.model).toBeUndefined();
		expect(() => zLimitsFile.parse({ harness: "gemini" })).toThrow();
	});

	test("harnessFor: job payload, then the runner override, then limits.yaml", () => {
		const cfg = (harness: "claude" | "codex", model?: string) =>
			({
				limits: zLimitsFile.parse({ harness, ...(model && { model }) }),
			}) as never;
		expect(harnessFor({}, undefined)).toEqual({ harness: "claude" });
		expect(harnessFor({}, cfg("codex", "gpt-x"))).toEqual({
			harness: "codex",
			model: "gpt-x",
		});
		expect(harnessFor({ harness: "claude" }, cfg("codex", "gpt-x"))).toEqual({
			harness: "claude",
		});
		expect(
			harnessFor({ harness: "claude", model: "opus" }, cfg("codex", "gpt-x")),
		).toEqual({ harness: "claude", model: "opus" });
		expect(harnessFor({}, cfg("codex"), { harness: "claude" })).toEqual({
			harness: "claude",
		});
		expect(harnessFor({ harness: "nope" }, cfg("codex"))).toEqual({
			harness: "codex",
		});
	});

	test("a scheduled brief runs on the harness limits.yaml names", async () => {
		const t = setup({ limits: "harness: codex\n" });
		const j = job(t.e, "brief", { trigger: "manual", args: {} });
		t.runner.startJob(t.e.state.getJob(j.id) as never);
		await t.dispatcher.tick();
		await t.runner.idle();
		const [a] = t.e.state.listAttempts(j.id);
		expect(a?.harness).toBe("codex");
		expect(t.markers()[0]?.args[0]).toBe("exec");
	});

	test("config_propose shows harness and model like the other limits", async () => {
		const t = setup();
		const call = (name: string, args: unknown) =>
			callTool(t.e.ctx, name, args, "all");
		const p = (await call("config_propose", {
			change: {
				target: "limits",
				op: "set",
				values: { harness: "codex", model: "gpt-5.1-codex" },
			},
		})) as Loose;
		expect(p.preview.diff).toContain("+harness: codex");
		expect(p.preview.diff).toContain("+model: gpt-5.1-codex");
		expect(p.preview.summary).toContain(
			"claude（默认模型）→ codex（gpt-5.1-codex）",
		);
		expect(p.preview.loosens).toEqual([]);
		await call("config_apply", { proposal_id: p.proposal_id });
		expect(t.e.config.config().limits).toMatchObject({
			harness: "codex",
			model: "gpt-5.1-codex",
		});
		// null takes the model out again
		const q = (await call("config_propose", {
			change: { target: "limits", op: "set", values: { model: null } },
		})) as Loose;
		expect(q.preview.diff).toContain("-model: gpt-5.1-codex");
		await call("config_apply", { proposal_id: q.proposal_id });
		expect(t.e.config.config().limits.model).toBeUndefined();
		const show = (await call("config_show", { targets: ["limits"] })) as Loose;
		expect(show.limits.summary.join("\n")).toContain(
			"无人值守运行用 codex，默认模型",
		);
	});
});

describe("spend_summary and runs_list", () => {
	function seeded() {
		const t = setup({ limits: "monthly_usd: 25\n" });
		t.e.at("2026-11-29T10:00:00Z");
		spent(t.e, "7"); // last month
		t.e.at("2026-12-01T10:00:00Z");
		const b = spent(t.e, "0.31", { kind: "brief" });
		t.e.at("2026-12-02T10:00:00Z");
		const w = spent(t.e, "0.125", {
			kind: "event_wake",
			harness: "codex",
			status: "failed",
		});
		t.e.at("2026-12-03T10:00:00Z");
		return { t, b, w };
	}

	test("every number has a ref that resolves to it", async () => {
		const { t } = seeded();
		const s = (await callTool(t.e.ctx, "spend_summary", {}, "all")) as Loose;
		expect(s).toMatchObject({
			month: "2026-12",
			estimated: true,
			total_usd: { value: "0.44" },
			runs: { value: 2 },
			cap_usd: { value: "25.00" },
			remaining_usd: { value: "24.56" },
			by_kind: { brief: { value: "0.31" }, event_wake: { value: "0.13" } },
			by_harness: { claude: { value: "0.31" }, codex: { value: "0.13" } },
		});
		const nums: Num[] = [
			s.total_usd,
			s.runs,
			s.cap_usd,
			s.remaining_usd,
			...Object.values(s.by_kind as Record<string, Num>),
			...Object.values(s.by_harness as Record<string, Num>),
		];
		for (const n of nums) {
			expect(parseRef(n.ref).kind).toBe("spend");
			expect(resolveRef(t.e.ctx, n.ref)).toEqual(n.value);
		}
		// a later run does not move the pinned refs; the unpinned form grows
		t.e.at("2026-12-03T11:00:00Z");
		spent(t.e, "1");
		for (const n of nums.slice(0, 2))
			expect(resolveRef(t.e.ctx, n.ref)).toEqual(n.value);
		const live = makeRef({
			kind: "spend",
			month: "2026-12",
			asOf: null,
			field: "total_usd",
			key: null,
		});
		expect(live).toBe("spend:2026-12:total_usd");
		expect(resolveRef(t.e.ctx, live)).toBe("1.44");
		// last month on request
		const nov = (await callTool(
			t.e.ctx,
			"spend_summary",
			{ month: "2026-11" },
			"all",
		)) as Loose;
		expect(nov.total_usd.value).toBe("7.00");
		expect(resolveRef(t.e.ctx, nov.total_usd.ref)).toBe("7.00");
	});

	test("spend refs: round trip, bad ones refused, a future instant not found", () => {
		const { t } = seeded();
		const r = makeRef({
			kind: "spend",
			month: "2026-12",
			asOf: "2026-12-03T10:00:00Z",
			field: "by_kind",
			key: "event_wake",
		});
		expect(parseRef(r)).toEqual({
			kind: "spend",
			month: "2026-12",
			asOf: "2026-12-03T10:00:00Z",
			field: "by_kind",
			key: "event_wake",
		});
		for (const bad of [
			"spend:2026-13:total_usd",
			"spend:2026-12:by_kind",
			"spend:2026-12:total_usd.x",
			"spend:2026-12:nope",
			"spend:2026-12",
		])
			expect(() => parseRef(bad), bad).toThrow(/invalid ref/);
		expect(() =>
			resolveRef(t.e.ctx, "spend:2026-12@2027-01-01T00%3A00%3A00Z:total_usd"),
		).toThrow(/ref not found/);
		expect(() => resolveRef(t.e.ctx, "spend:2026-12:by_kind.workflow")).toThrow(
			/ref not found/,
		);
	});

	test("runs_list: newest first, kind filter, cost and provenance status", async () => {
		const { t, b, w } = seeded();
		mkdirSync(join(t.e.home, "runs", b.id), { recursive: true });
		writeFileSync(
			join(t.e.home, "runs", b.id, "meta.json"),
			JSON.stringify({ provenance: { status: "passed" } }),
		);
		// an in-process job is not a run
		t.e.state.enqueueJob({
			kind: "sync.mock",
			key: "sync:1",
			payload: {},
			maxAttempts: 1,
		});
		const r = (await callTool(t.e.ctx, "runs_list", {}, "all")) as Loose;
		expect(r.runs.map((x: Loose) => x.job_id).slice(0, 2)).toEqual([
			w.id,
			b.id,
		]);
		expect(r.runs.some((x: Loose) => x.kind === "sync.mock")).toBe(false);
		expect(r.runs[0]).toMatchObject({
			kind: "event_wake",
			trigger: "manual",
			status: "failed",
			cost_usd: "0.13",
			provenance_status: null,
		});
		expect(r.runs[1]).toMatchObject({
			kind: "brief",
			status: "succeeded",
			cost_usd: "0.31",
			provenance_status: "passed",
		});
		const only = (await callTool(
			t.e.ctx,
			"runs_list",
			{ kind: "brief", limit: 1 },
			"all",
		)) as Loose;
		expect(only.runs).toHaveLength(1);
		expect(only.runs[0].job_id).toBe(b.id);
	});

	test.each(["spend_summary", "runs_list"])(
		"%s is main-only: any token gets -32002",
		async (name) => {
			const t = setup();
			for (const scopes of [["portfolio"], ["runs"]]) {
				const err = await callTool(t.e.ctx, name, {}, scopes as never).catch(
					(e: unknown) => e,
				);
				expect(err).toBeInstanceOf(ToolError);
				expect((err as ToolError).rpcCode).toBe(-32002);
			}
		},
	);
});
