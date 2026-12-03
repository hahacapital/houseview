import { Decimal } from "decimal.js";
import { describe, expect, test } from "vitest";
import { firesPerMonth } from "../src/config/schedule.js";
import { ABSENT } from "../src/config/store.js";
import { DataEngineUnavailable } from "../src/dataengine/supervisor.js";
import { codeOf, NOW, setup } from "./support/config-env.js";

const brief = {
	target: "schedules",
	op: "upsert",
	item: { id: "morning", kind: "brief", cron: "0 8 * * 1-5" },
};

describe("config_propose: schedules", () => {
	test("weekday 08:00 brief: next runs, quota note, default cost", async () => {
		const t = setup();
		const r = await t.propose(brief, "claude-code");
		const p = r.preview;
		expect(p.next_runs).toHaveLength(3);
		expect(p.next_runs[0]).toMatchObject({
			id: "morning",
			local: "2026-12-04 08:00",
			zone: "Asia/Shanghai",
			describe: "工作日 08:00",
		});
		expect(p.uses_quota).toBe(true);
		expect(p.cost.basis).toBe("default");
		expect(p.cost.label).toBe("估算");
		const perMonth = firesPerMonth("0 8 * * 1-5", "Asia/Shanghai", NOW);
		expect(perMonth).toBeGreaterThan(21);
		expect(perMonth).toBeLessThan(22.5);
		expect(p.cost.monthly_usd).toBe(
			new Decimal("0.3").times(perMonth).toFixed(2),
		);
		expect(p.cost.total_monthly_usd).toBe(p.cost.monthly_usd);
		expect(p.loosens).toEqual([]);
		expect(p.test.status).toBe("skipped");
		expect(p.summary).toContain("会在后台用你的额度");
		expect(p.summary).toContain("工作日 08:00");
		expect(p.summary).toContain("本机时区 Asia/Shanghai");
		expect(p.summary).toContain("新增");
		expect(p.diff).toContain("+    cron: 0 8 * * 1-5");
		expect(r.expires_at).toBe("2026-12-03T10:30:00Z");
		const row = t.state.getProposal(r.proposal_id);
		expect(row).toMatchObject({
			status: "open",
			client: "claude-code",
			expiresAt: "2026-12-03T10:30:00Z",
			baseHashes: { schedules: ABSENT },
		});
		expect(row?.change).toMatchObject(brief);
	});

	test("ten finished brief attempts switch the estimate to history", async () => {
		const t = setup();
		for (let i = 0; i < 10; i++) {
			const j = t.state.enqueueJob({
				kind: "brief",
				key: `b${i}`,
				payload: {},
			});
			const { attempt } = t.state.startAttempt(j.id, {
				scopes: ["portfolio"],
				ttlSec: 600,
			});
			t.state.finishAttempt(attempt.id, {
				status: "succeeded",
				costUsd: "0.5",
			});
		}
		const p = (await t.propose(brief)).preview;
		expect(p.cost.basis).toBe("history");
		const perMonth = firesPerMonth("0 8 * * 1-5", "Asia/Shanghai", NOW);
		expect(p.cost.monthly_usd).toBe(
			new Decimal("0.5").times(perMonth).toFixed(2),
		);
	});

	test("an existing id is a change, and the file's own timezone is used", async () => {
		const t = setup({
			files: {
				schedules:
					"timezone: America/New_York\nitems:\n  - {id: morning, kind: brief, cron: '0 7 * * *'}\n",
			},
		});
		t.svc.store.load();
		const p = (await t.propose(brief)).preview;
		expect(p.summary).toContain("修改");
		expect(p.summary).not.toContain("本机时区");
		expect(p.next_runs[0].zone).toBe("America/New_York");
		expect(p.diff).toContain(
			"-  - {id: morning, kind: brief, cron: '0 7 * * *'}",
		);
		expect(p.diff).toContain("+    cron: 0 8 * * 1-5");
	});

	test("a workflow schedule over the per-run cap warns", async () => {
		const t = setup();
		const p = (
			await t.propose({
				target: "schedules",
				op: "upsert",
				item: {
					id: "impact",
					kind: "workflow",
					cron: "0 9 * * 1",
					args: { workflow: "event_impact" },
				},
			})
		).preview;
		expect(p.warnings.join("\n")).toContain("单次");
	});

	test("monthly total over the monthly cap warns", async () => {
		const t = setup({ files: { limits: "monthly_usd: 5\n" } });
		t.svc.store.load();
		const p = (await t.propose(brief)).preview;
		expect(p.warnings.join("\n")).toContain("每月上限");
	});
});

describe("config_propose: limits and push", () => {
	test("raising monthly_usd loosens; lowering does not", async () => {
		const t = setup();
		const up = (
			await t.propose({
				target: "limits",
				op: "set",
				values: { monthly_usd: 50 },
			})
		).preview;
		expect(up.loosens).toHaveLength(1);
		expect(up.loosens[0]).toContain("30");
		expect(up.loosens[0]).toContain("50");
		expect(up.summary).toContain("⚠ 放宽");
		expect(up.uses_quota).toBe(false);
		const down = (
			await t.propose({
				target: "limits",
				op: "set",
				values: { monthly_usd: 20 },
			})
		).preview;
		expect(down.loosens).toEqual([]);
		expect(down.summary).not.toContain("⚠ 放宽");
	});

	test("api_key auth and env secrets count as loosening", async () => {
		const t = setup({ files: { limits: "env_secrets: false\n" } });
		t.svc.store.load();
		const p = (
			await t.propose({
				target: "limits",
				op: "set",
				values: { auth: "api_key", env_secrets: true },
			})
		).preview;
		expect(p.loosens).toHaveLength(2);
	});

	test("turning on event alerts uses quota and loosens; null clears quiet hours", async () => {
		const t = setup({
			files: { push: "quiet_hours: {start: '23:00', end: '07:00'}\n" },
		});
		t.svc.store.load();
		const p = (
			await t.propose({
				target: "push",
				op: "set",
				values: { event_alerts: { enabled: true }, quiet_hours: null },
			})
		).preview;
		expect(p.uses_quota).toBe(true);
		expect(p.loosens.join()).toContain("事件唤醒");
		expect(Number(p.cost.monthly_usd)).toBeCloseTo(10 * 30 * 0.15, 2);
		expect(p.diff).toContain("-quiet_hours:");
	});
});

describe("config_propose: rules", () => {
	const rule = {
		target: "rules",
		op: "upsert",
		item: {
			id: "spy-ma",
			asset: "SPY",
			signal: "close > sma(close, n)",
			params: { n: 200 },
		},
	};

	test("tests the rule's current value on the DataEngine", async () => {
		const t = setup();
		const p = (await t.propose(rule)).preview;
		expect(p.test.status).toBe("ok");
		expect(p.test.detail).toContain("2026-12-02");
		expect(t.calls).toEqual([
			[
				"signals_eval",
				{
					asset: "SPY",
					signal: "close > sma(close, n)",
					params: { n: 200 },
					as_of: "2026-12-03T10:00:00Z",
				},
			],
		]);
	});

	test("an unavailable DataEngine still makes the proposal", async () => {
		const t = setup({
			engine: async () => {
				throw new DataEngineUnavailable("没装 uv");
			},
		});
		const r = await t.propose(rule);
		expect(r.preview.test.status).toBe("failed");
		expect(r.preview.test.detail).toContain("没装 uv");
		expect(t.state.getProposal(r.proposal_id)?.status).toBe("open");
	});

	test("a slow engine does not hold up the proposal", async () => {
		const t = setup({ engine: () => new Promise(() => {}) });
		t.svc.testerBudgetMs = 50;
		const r = await t.propose(rule);
		expect(r.preview.test.status).toBe("failed");
		expect(r.preview.test.detail).toContain("没算完");
	});
});

describe("config_propose: refusals", () => {
	const count = (t: ReturnType<typeof setup>) =>
		t.state.listProposals(["open"]).length;

	test.each([
		["bad cron", { ...brief, item: { ...brief.item, cron: "61 8 * * *" } }],
		["4-field cron", { ...brief, item: { ...brief.item, cron: "0 8 * *" } }],
		[
			"bad asset",
			{
				target: "rules",
				op: "upsert",
				item: { id: "x", asset: "", signal: "close > 1" },
			},
		],
		["remove a missing id", { target: "rules", op: "remove", id: "nope" }],
		["unknown key", { target: "limits", op: "set", values: { budget: 1 } }],
		[
			"unwired target",
			{ target: "vault_grant", entry: "fred", connector: "agent:x" },
		],
	])("%s is invalid_args and stores nothing", async (_n, change) => {
		const t = setup();
		const r = await codeOf(t.propose(change));
		expect(r?.[0]).toBe("invalid_args");
		expect(count(t)).toBe(0);
	});

	test("bad cron message is readable", async () => {
		const t = setup();
		const r = await codeOf(
			t.propose({ ...brief, item: { ...brief.item, cron: "61 8 * * *" } }),
		);
		expect(r?.[2]).toContain("cron");
	});

	test("a token caller is refused", async () => {
		const t = setup();
		const r = await codeOf(
			t.call("config_propose", { change: brief }, ["config"]),
		);
		expect(r?.slice(0, 2)).toEqual(["forbidden", -32002]);
		expect(count(t)).toBe(0);
	});

	test("outside the daemon the tool says the service is off", async () => {
		const t = setup();
		t.ctx.services = undefined;
		const r = await codeOf(t.propose(brief));
		expect(r?.[0]).toBe("failed");
	});
});
