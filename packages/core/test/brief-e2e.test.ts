import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type BriefOutput,
	makeRef,
	TOOL_SPECS,
	zRunMeta,
} from "@houseview/protocol";
import type { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import { checkBriefOutput, renderOutput } from "../src/jobs/brief.js";
import { RESTART_ERROR, Runner } from "../src/runner/runner.js";
import { OutboxDispatcher } from "../src/state/dispatch.js";
import { RECOVERED_FAILED, recover } from "../src/state/recover.js";
import type { Job } from "../src/state/store.js";
import { FakePush, schedulerEnv } from "./support/scheduler-env.js";
import { FAKE_SECRET, filesContaining } from "./support/secret-grep.js";

const FIX = fileURLToPath(new URL("./fixtures/", import.meta.url));
const PLUGIN = fileURLToPath(new URL("../../../plugin", import.meta.url));
const SESSION = "11111111-1111-1111-1111-111111111111";
const AS_OF = "2026-12-02T00:00:00Z";

/** FakePush plus the two PushService reads a brief makes. */
class CountingPush extends FakePush {
	readonly capped: Record<string, number> = {};
	localDate(at: DateTime): string {
		return at.toUTC().toFormat("yyyy-MM-dd");
	}
	cappedOn(date: string): number {
		return this.capped[date] ?? 0;
	}
}

const ref = (seriesId: string, obsDate: string) =>
	makeRef({ kind: "series", seriesId, obsDate, vintage: "", asOf: AS_OF });
const NVDA = ref("yahoo:NVDA:close_raw", "2026-12-01");
const CPI = ref("fred:CPIAUCSL", "2026-10-01");

/** A brief whose NVDA close is written as `close` (the source says 145.25). */
function brief(close = "145.25", extra = ""): BriefOutput {
	return {
		headline: "英伟达收盘价和通胀数据",
		items: [
			{
				title: "通胀数据",
				body: "10 月 CPI 指数 324.5，比上月略升。",
				importance: 2,
				claims: [
					{
						text: "10 月 CPI 指数 324.5",
						numbers: [{ value: "324.5", ref: CPI }],
					},
				],
			},
			{
				title: "英伟达",
				body: `NVDA 昨天收盘 ${close} 美元。${extra}`,
				importance: 5,
				claims: [
					{
						text: `NVDA 昨天收盘 ${close} 美元`,
						numbers: [{ value: close, ref: NVDA }],
					},
				],
			},
		],
	};
}

function setup(
	outputs: unknown[],
	harness: "claude" | "codex" = "claude",
	files?: Record<string, string>,
) {
	const e = schedulerEnv(files ? { files } : {});
	const push = new CountingPush();
	(e.svc as { push: unknown }).push = push;
	// A vault redactor that knows the fixed fake secret.
	(e.svc as { vault?: unknown }).vault = {
		redactor: {
			redact: (s: string) => s.replaceAll(FAKE_SECRET, "[vault:k]"),
			redactJson: <T>(v: T) =>
				JSON.parse(JSON.stringify(v).replaceAll(FAKE_SECRET, "[vault:k]")) as T,
		},
	};
	for (const [id, obsDate, value] of [
		["yahoo:NVDA:close_raw", "2026-12-01", 145.25],
		["fred:CPIAUCSL", "2026-10-01", 324.5],
	] as const) {
		e.ctx.series.upsertSeries({
			id,
			name: id,
			source: "t",
			unit: "u",
			freq: "D",
			connectorHash: "",
			license: "",
		});
		e.ctx.series.addObservations([
			{
				seriesId: id,
				obsDate,
				availableAt: "2026-12-01T22:00:00Z",
				value,
				vintage: "",
				fetchedAt: "2026-12-01T22:00:00Z",
			},
		]);
	}
	const marker = join(e.home, "marker.jsonl");
	const fake = {
		FAKE_MARKER: marker,
		FAKE_OUTPUTS: JSON.stringify(outputs),
		FAKE_ROUND_FILE: join(e.home, "round"),
		FAKE_SECRET,
	};
	const runner = new Runner(e.svc, {
		bins: {
			claude: join(FIX, "fake-claude.mjs"),
			codex: join(FIX, "fake-codex.mjs"),
		},
		pluginDir: PLUGIN,
		mcpServer: { command: "node", args: ["/nonexistent/shim.mjs"] },
		harness,
		baseEnv: { ...process.env, ...fake },
		passEnv: Object.keys(fake),
		killGraceMs: 300,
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
	/** Starts `job` through the scheduler entry and runs every attempt it leads to. */
	const runJob = async (job: Job) => {
		runner.startJob(job);
		for (let i = 0; i < 4; i++) {
			await dispatcher.tick();
			await runner.idle();
		}
		const meta = zRunMeta.parse(
			JSON.parse(
				readFileSync(join(e.home, "runs", job.id, "meta.json"), "utf8"),
			),
		);
		return {
			job: e.state.getJob(job.id),
			attempts: e.state.listAttempts(job.id),
			meta,
		};
	};
	const briefJob = (args: unknown = { focus: ["NVDA"] }) =>
		e.state.enqueueJob({
			kind: "brief",
			key: `brief:${Math.random()}`,
			payload: { trigger: "schedule", schedule_id: "morning", fire: "x", args },
			maxAttempts: 1,
		});
	return { e, push, runner, markers, runJob, briefJob };
}

const flag = (args: string[], f: string) => {
	const i = args.indexOf(f);
	return i < 0 ? undefined : args[i + 1];
};

describe("scheduled brief end to end (plan 6 H2)", () => {
	test("every number checks out: one attempt, one brief push, provenance ok", async () => {
		const t = setup([brief()]);
		const { job, attempts, meta } = await t.runJob(t.briefJob());
		expect(job?.status).toBe("succeeded");
		expect(attempts.map((a) => a.status)).toEqual(["succeeded"]);
		expect(meta.provenance).toMatchObject({
			status: "ok",
			attempt: 1,
			checked: 2,
			failures: [],
			rewritten: false,
		});
		expect(t.push.sent).toHaveLength(1);
		const [p] = t.push.sent;
		expect(p?.key).toBe(`brief:${job?.id}`);
		expect(p?.o).toMatchObject({ jobId: job?.id, countsTowardCap: false });
		expect(p?.message.kind).toBe("brief");
		expect(p?.message.title).toBe("英伟达收盘价和通胀数据");
		// by importance: NVDA (5) before CPI (2)
		const body = p?.message.body ?? "";
		expect(body.indexOf("【英伟达】")).toBeLessThan(
			body.indexOf("【通胀数据】"),
		);
		expect(body).not.toContain("未核实");
		expect(body).not.toContain("昨天另有");

		// the prompt names the ET date and the focus; scopes as the plan lists
		const [m] = t.markers();
		const prompt = flag(m.args, "-p") ?? "";
		expect(prompt).toContain("今天是 2026-12-03（美东日期）");
		expect(prompt).toContain("重点关注：NVDA");
		const allowed = (flag(m.args, "--allowedTools") ?? "").split(",");
		for (const scope of ["backtest", "records", "calendar"]) {
			const tool = TOOL_SPECS.find((s) => s.scope === scope);
			expect(allowed).toContain(`mcp__houseview__${tool?.name}`);
		}
	});

	test("one wrong number, fixed by the rewrite: two attempts, the second resumes the session", async () => {
		const t = setup([brief("150.25"), brief()]);
		const { job, attempts, meta } = await t.runJob(t.briefJob());
		expect(job?.status).toBe("succeeded");
		expect(attempts.map((a) => [a.n, a.status, a.sessionId])).toEqual([
			[1, "succeeded", SESSION],
			[2, "succeeded", SESSION],
		]);
		const [first, second] = t.markers();
		expect(flag(first.args, "--resume")).toBeUndefined();
		expect(flag(second.args, "--resume")).toBe(SESSION);
		// resumed in the work dir that owns the session, with a fresh token
		expect(second.cwd).toBe(
			join(t.e.home, "runs", job?.id as string, "work-1"),
		);
		expect(second.mcp.env.HOUSEVIEW_TOKEN).not.toBe(
			first.mcp.env.HOUSEVIEW_TOKEN,
		);
		const rewrite = flag(second.args, "-p") ?? "";
		expect(rewrite).toContain("「150.25」");
		expect(rewrite).toContain("145.25");
		expect(rewrite).toContain("请重写");
		expect(meta.provenance).toMatchObject({
			status: "ok",
			attempt: 2,
			rewritten: true,
			failures: [],
		});
		expect(meta.provenance?.first_failures).toHaveLength(1);
		expect(meta.provenance?.first_failures?.[0]).toMatchObject({
			status: "mismatch",
			value: "150.25",
			expected: "145.25",
		});
		expect(meta.attempts.map((a) => a.output)).toEqual([
			"output-1.json",
			"output-2.json",
		]);
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message.body).toContain("145.25");
		expect(t.push.sent[0]?.message.body).not.toContain("未核实");
	});

	test("wrong twice: sent anyway, with the warning at the end", async () => {
		const t = setup([brief("150.25")]);
		const { job, attempts, meta } = await t.runJob(t.briefJob());
		expect(job?.status).toBe("succeeded");
		expect(attempts).toHaveLength(2);
		expect(meta.provenance).toMatchObject({
			status: "unverified",
			attempt: 2,
			rewritten: true,
		});
		expect(meta.provenance?.failures).toHaveLength(1);
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message.body.endsWith("⚠ 有 1 个数字未核实。")).toBe(
			true,
		);
	});

	test("no rewrite past the monthly cap: the first output goes out unverified", async () => {
		// $1 per run: the first run fits under $1.5, a rewrite on top of it would not.
		const t = setup([brief("150.25")], "claude", {
			limits: "monthly_usd: 1.5\n",
		});
		const { job, attempts, meta } = await t.runJob(t.briefJob());
		expect(job?.status).toBe("succeeded");
		expect(attempts).toHaveLength(1);
		expect(meta.provenance).toMatchObject({ status: "unverified" });
		expect(t.push.sent).toHaveLength(1);
		expect(t.push.sent[0]?.message.body.endsWith("⚠ 有 1 个数字未核实。")).toBe(
			true,
		);
	});

	test("a number in the body with no claim behind it fails the check", async () => {
		const t = setup([brief("145.25", "市值约 3.5 万亿美元。")]);
		const { attempts, meta } = await t.runJob(t.briefJob());
		expect(attempts).toHaveLength(2);
		expect(meta.provenance?.status).toBe("unverified");
		expect(meta.provenance?.failures[0]).toMatchObject({
			where: "第 2 条「英伟达」",
			status: "missing_ref",
			value: "3.5 万亿",
		});
	});

	test("a rewrite that fails sends the first output, unverified, and no failure notice", async () => {
		const t = setup([brief("150.25"), "fail"]);
		const { job, attempts, meta } = await t.runJob(t.briefJob());
		expect(attempts.map((a) => a.status)).toEqual(["succeeded", "failed"]);
		expect(job?.status).toBe("failed");
		expect(meta.provenance).toMatchObject({
			status: "unverified",
			attempt: 1,
			rewritten: false,
		});
		expect(meta.provenance?.rewrite_error).toMatch(/退出码 1/);
		expect(t.push.sent).toHaveLength(1);
		const [p] = t.push.sent;
		expect(p?.message.kind).toBe("brief");
		expect(p?.message.body).toContain(
			"⚠ 有 1 个数字未核实（重写没有完成，发的是第一次的结果）。",
		);
	});

	test("a restart during the rewrite sends the first output, unverified, exactly once", async () => {
		const t = setup([brief("150.25"), brief()]);
		const job = t.briefJob();
		// The first run ends; its rewrite attempt opens but never spawns: the
		// daemon dies while it runs.
		t.runner.startJob(job);
		await new OutboxDispatcher(t.e.state, t.runner.outboxHandlers).tick();
		await t.runner.idle();
		expect(t.e.state.listAttempts(job.id).map((a) => a.status)).toEqual([
			"succeeded",
			"running",
		]);
		expect(t.push.sent).toHaveLength(0);
		const rep = recover(t.e.state, () => false);
		expect(rep.failedJobs).toEqual([job.id]);
		// The next daemon's runner reports it once, however often it restarts.
		const next = () => new Runner(t.e.svc, { pluginDir: PLUGIN });
		next().start();
		next().start();
		expect(t.push.sent).toHaveLength(1);
		const [p] = t.push.sent;
		expect(p?.message.kind).toBe("brief");
		expect(p?.message.body).toContain("NVDA 昨天收盘 150.25 美元");
		expect(p?.message.body).toContain(
			"⚠ 有 1 个数字未核实（重写没有完成，发的是第一次的结果）。",
		);
		const meta = zRunMeta.parse(
			JSON.parse(
				readFileSync(join(t.e.home, "runs", job.id, "meta.json"), "utf8"),
			),
		);
		expect(meta.provenance).toMatchObject({
			status: "unverified",
			attempt: 1,
			rewritten: false,
			rewrite_error: RESTART_ERROR,
		});
		expect(t.e.state.kvList(RECOVERED_FAILED)).toEqual([]);
	});

	test("a restart during a first run pushes the failure notice once", async () => {
		const t = setup([brief()]);
		const job = t.briefJob();
		t.runner.startJob(job); // spawn row queued, never delivered
		recover(t.e.state, () => false);
		new Runner(t.e.svc, { pluginDir: PLUGIN }).start();
		new Runner(t.e.svc, { pluginDir: PLUGIN }).start();
		expect(t.push.sent.map((s) => s.message.kind)).toEqual(["system"]);
		expect(t.push.sent[0]?.message.title).toBe("简报没有完成");
		expect(t.push.sent[0]?.message.body).toContain(RESTART_ERROR);
	});

	test("a first attempt that fails pushes the failure notice, as before", async () => {
		const t = setup(["fail"]);
		const { attempts } = await t.runJob(t.briefJob());
		expect(attempts).toHaveLength(1);
		expect(t.push.sent.map((s) => s.message.kind)).toEqual(["system"]);
	});

	test("two pushes capped yesterday: the brief opens with the note", async () => {
		const t = setup([brief()]);
		t.push.capped["2026-12-02"] = 2;
		await t.runJob(t.briefJob());
		expect(
			t.push.sent[0]?.message.body.startsWith(
				"昨天另有 2 条提醒未推送（超过每日推送上限）。",
			),
		).toBe(true);
	});

	test("the fake secret never reaches runs/ or a push", async () => {
		const t = setup([
			brief("150.25", `密钥 ${FAKE_SECRET}`),
			brief("145.25", `密钥 ${FAKE_SECRET}`),
		]);
		const { job } = await t.runJob(t.briefJob());
		expect(job?.status).toBe("succeeded");
		expect(filesContaining(join(t.e.home, "runs"), FAKE_SECRET)).toEqual([]);
		expect(filesContaining(join(t.e.home, "logs"), FAKE_SECRET)).toEqual([]);
		expect(t.push.sent).toHaveLength(1);
		expect(JSON.stringify(t.push.sent)).not.toContain(FAKE_SECRET);
		expect(t.push.sent[0]?.message.body).toContain("[vault:k]");
	});

	test("codex: the rewrite is `exec resume` on the same thread", async () => {
		const t = setup([brief("150.25"), brief()], "codex");
		const { attempts, meta } = await t.runJob(t.briefJob());
		const thread = "22222222-2222-2222-2222-222222222222";
		expect(attempts.map((a) => a.sessionId)).toEqual([thread, thread]);
		const [, second] = t.markers();
		expect(second.args[1]).toBe("resume");
		expect(second.args).toContain(thread);
		expect(meta.provenance?.status).toBe("ok");
		expect(t.push.sent).toHaveLength(1);
	});
});

describe("event wake through the same path (plan 6 H2)", () => {
	const hit = {
		key: "move:NVDA:2026-12-03",
		type: "move",
		symbol: "NVDA",
		date: "2026-12-03",
		title: "NVDA 盘中大跌",
		body: "盘中跌 6%",
		refs: [],
		prompt: "NVDA 盘中跌了 6%，占组合 12%。",
	};
	const eventJob = (t: ReturnType<typeof setup>) =>
		t.e.state.enqueueJob({
			kind: "event_wake",
			key: `event:${hit.key}`,
			payload: { trigger: "event", event_key: hit.key, event: hit },
			maxAttempts: 1,
		});

	test("a checked event wake is pushed as an event alert under the event's key", async () => {
		const t = setup([brief("150.25"), brief()]);
		const { attempts, meta } = await t.runJob(eventJob(t));
		expect(attempts).toHaveLength(2);
		expect(meta.provenance?.status).toBe("ok");
		expect(t.push.sent).toHaveLength(1);
		const [p] = t.push.sent;
		expect(p?.key).toBe(`event:${hit.key}`);
		expect(p?.message.kind).toBe("event");
		expect(p?.o).toMatchObject({ countsTowardCap: true });
		const prompt = flag(t.markers()[0].args, "-p") ?? "";
		expect(prompt).toContain("NVDA 盘中跌了 6%");
		expect(prompt).toContain("今天是 2026-12-03");
		expect(flag(t.markers()[0].args, "--append-system-prompt")).toContain(
			"## 技能：event-impact",
		);
	});

	test("an event wake whose rewrite fails still sends the agent's first answer, not the fixed alert", async () => {
		const t = setup([brief("150.25"), "fail"]);
		await t.runJob(eventJob(t));
		expect(t.push.sent.map((s) => [s.message.kind, s.key])).toEqual([
			["event", `event:${hit.key}`],
		]);
		expect(t.push.sent[0]?.message.title).toBe("英伟达收盘价和通胀数据");
	});
});

describe("checkBriefOutput and renderOutput", () => {
	test("a number in the headline must be listed in some item", () => {
		const t = setup([]);
		const out = brief();
		expect(checkBriefOutput(t.e.ctx, out).ok).toBe(true);
		const bad = { ...out, headline: "英伟达收盘 145.25，另有 7.5 的变化" };
		const v = checkBriefOutput(t.e.ctx, bad);
		expect(v.failures).toEqual([
			expect.objectContaining({
				where: "headline",
				status: "missing_ref",
				value: "7.5",
			}),
		]);
	});

	test("an empty brief says so", () => {
		const m = renderOutput("brief", { headline: "平静的一天", items: [] });
		expect(m.body).toBe("今天没有需要关注的内容。");
	});
});
