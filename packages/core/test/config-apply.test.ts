import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readChanges } from "../src/config/changes.js";
import {
	CLIENTS_WITHOUT_TOOL_CONFIRM,
	ConfigService,
	type PendingConfirmation,
} from "../src/config/service.js";
import { codeOf, type Loose, setup } from "./support/config-env.js";

const brief = {
	target: "schedules",
	op: "upsert",
	item: { id: "morning", kind: "brief", cron: "0 8 * * 1-5" },
};
const limits = (monthly_usd: number) => ({
	target: "limits",
	op: "set",
	values: { monthly_usd },
});

type T = ReturnType<typeof setup>;
const apply = (t: T, id: string, client?: string) =>
	t.call("config_apply", { proposal_id: id }, "all", client) as Promise<Loose>;
const undo = (t: T, change_id?: string, client?: string) =>
	t.call(
		"config_undo",
		change_id ? { change_id } : {},
		"all",
		client,
	) as Promise<Loose>;
const yaml = (t: T, f: string) => {
	const p = join(t.home, "config", `${f}.yaml`);
	return existsSync(p) ? readFileSync(p, "utf8") : null;
};

describe("config_apply", () => {
	test("propose then apply writes the file, records the change and reloads", async () => {
		const t = setup();
		const reloads: string[] = [];
		t.svc.store.onReload((_c, f) => reloads.push(f));
		const { proposal_id } = await t.propose(brief);
		expect(yaml(t, "schedules")).toBeNull();
		const r = await apply(t, proposal_id);
		expect(r.status).toBe("applied");
		expect(r.effective).toHaveLength(3);
		expect(yaml(t, "schedules")).toContain("cron: 0 8 * * 1-5");
		expect(reloads).toEqual(["schedules"]);
		const ch = readChanges(t.home);
		expect(ch).toHaveLength(1);
		expect(ch[0]).toMatchObject({
			id: r.change_id,
			file: "schedules",
			source: "proposal",
			proposal_id,
		});
		expect(t.state.getProposal(proposal_id)?.status).toBe("applied");
		expect(t.svc.config().schedules.items[0]?.id).toBe("morning");
	});

	test("an expired proposal is refused and marked expired", async () => {
		const t = setup();
		const { proposal_id } = await t.propose(brief);
		t.advance(31 * 60);
		const r = await codeOf(apply(t, proposal_id));
		expect(r?.[0]).toBe("failed");
		expect(r?.[2]).toContain("提议已过期，请重新提议");
		expect(t.state.getProposal(proposal_id)?.status).toBe("expired");
		expect(yaml(t, "schedules")).toBeNull();
	});

	test("a hand edit after proposing cancels the proposal", async () => {
		const t = setup();
		const { proposal_id } = await t.propose(limits(50));
		writeFileSync(join(t.home, "config", "limits.yaml"), "monthly_usd: 35\n");
		const r = await codeOf(apply(t, proposal_id));
		expect(r?.[0]).toBe("failed");
		expect(r?.[2]).toContain("配置在提议之后被改过");
		expect(t.state.getProposal(proposal_id)?.status).toBe("cancelled");
		expect(yaml(t, "limits")).toBe("monthly_usd: 35\n");
	});

	test("of two proposals on one file, only the first applied wins", async () => {
		const t = setup();
		const a = await t.propose(limits(40));
		const b = await t.propose(limits(20));
		expect((await apply(t, a.proposal_id)).status).toBe("applied");
		const r = await codeOf(apply(t, b.proposal_id));
		expect(r?.[2]).toContain("配置在提议之后被改过");
		expect(t.svc.config().limits.monthly_usd).toBe(40);
	});

	test("proposals on different files do not block each other", async () => {
		const t = setup();
		const a = await t.propose(limits(40));
		const b = await t.propose(brief);
		await apply(t, a.proposal_id);
		expect((await apply(t, b.proposal_id)).status).toBe("applied");
	});

	test("applying twice, or an unknown id, is invalid_args", async () => {
		const t = setup();
		const { proposal_id } = await t.propose(brief);
		await apply(t, proposal_id);
		expect((await codeOf(apply(t, proposal_id)))?.[0]).toBe("invalid_args");
		expect((await codeOf(apply(t, "proposal_nope")))?.[0]).toBe("invalid_args");
		expect(readChanges(t.home)).toHaveLength(1);
	});

	test("a crash between writing the file and recording it is recovered on restart", async () => {
		let fail = true;
		const t = setup({
			service: {
				hooks: {
					afterFileWrite: () => {
						if (fail) throw new Error("killed");
					},
				},
			},
		});
		const { proposal_id } = await t.propose(limits(45));
		expect((await codeOf(apply(t, proposal_id)))?.[0]).toBe("failed");
		fail = false;
		expect(readChanges(t.home)).toHaveLength(0);
		expect(yaml(t, "limits")).toContain("monthly_usd: 45");
		// Restart: a new service on the same home runs the start-up check.
		const again = new ConfigService({
			home: t.home,
			clock: () => t.svc.now(),
			state: t.state,
		});
		again.start();
		again.close();
		const ch = readChanges(t.home);
		expect(ch).toHaveLength(1);
		expect(ch[0]).toMatchObject({
			file: "limits",
			source: "manual_edit",
			proposal_id,
		});
		expect(ch[0]?.note).toContain(proposal_id);
		expect(t.state.getProposal(proposal_id)?.status).toBe("applied");
		expect(again.config().limits.monthly_usd).toBe(45);
	});
});

describe("clients that cannot confirm a single tool", () => {
	const codex = "codex-mcp-client";
	function withGateway(gateway = true) {
		const t = setup({ service: { clientsWithoutToolConfirm: [codex] } });
		const sent: PendingConfirmation[] = [];
		if (gateway)
			t.svc.setConfirmGateway({
				request: (p) => {
					sent.push(p);
					return { via: "telegram" };
				},
			});
		return { t, sent };
	}

	test("the probe found Codex can ask per tool, so no client is listed", () => {
		expect(CLIENTS_WITHOUT_TOOL_CONFIRM).toEqual([]);
	});

	test("apply waits for a Telegram confirmation, then applies", async () => {
		const { t, sent } = withGateway();
		const { proposal_id } = await t.propose(limits(45), codex);
		const r = await apply(t, proposal_id, codex);
		expect(r).toEqual({
			status: "awaiting_confirmation",
			via: "telegram",
			proposal_id,
		});
		expect(yaml(t, "limits")).toBeNull();
		expect(t.state.getProposal(proposal_id)?.status).toBe(
			"awaiting_confirmation",
		);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.proposal_id).toBe(proposal_id);
		expect(sent[0]?.summary).toContain("每月花费上限");
		// A second apply from the agent does not apply or resend.
		expect((await codeOf(apply(t, proposal_id, codex)))?.[0]).toBe(
			"invalid_args",
		);
		const done = t.svc.applyConfirmed(proposal_id, "telegram_confirm");
		expect(done.status).toBe("applied");
		expect(yaml(t, "limits")).toContain("monthly_usd: 45");
		expect(readChanges(t.home).at(-1)?.source).toBe("telegram_confirm");
		expect(t.state.getProposal(proposal_id)?.status).toBe("applied");
	});

	test("a Telegram cancel closes the proposal", async () => {
		const { t } = withGateway();
		const { proposal_id } = await t.propose(limits(45), codex);
		await apply(t, proposal_id, codex);
		expect(t.svc.cancel(proposal_id)).toBe(true);
		expect(t.state.getProposal(proposal_id)?.status).toBe("cancelled");
		expect(() =>
			t.svc.applyConfirmed(proposal_id, "telegram_confirm"),
		).toThrow();
	});

	test("a confirmation still checks the files did not change", async () => {
		const { t } = withGateway();
		const { proposal_id } = await t.propose(limits(45), codex);
		await apply(t, proposal_id, codex);
		writeFileSync(join(t.home, "config", "limits.yaml"), "monthly_usd: 35\n");
		expect(() => t.svc.applyConfirmed(proposal_id, "telegram_confirm")).toThrow(
			/被改过/,
		);
		expect(t.state.getProposal(proposal_id)?.status).toBe("cancelled");
	});

	test("without Telegram the error says how to confirm", async () => {
		const { t } = withGateway(false);
		const { proposal_id } = await t.propose(limits(45), codex);
		const r = await codeOf(apply(t, proposal_id, codex));
		expect(r?.[0]).toBe("failed");
		expect(r?.[2]).toContain("Telegram");
		expect(r?.[2]).toContain("Claude Code");
		expect(t.state.getProposal(proposal_id)?.status).toBe("open");
	});

	test("undo waits for confirmation too", async () => {
		const { t, sent } = withGateway();
		const p = await t.propose(limits(45));
		await apply(t, p.proposal_id);
		const r = await undo(t, undefined, codex);
		expect(r.status).toBe("awaiting_confirmation");
		expect(t.svc.config().limits.monthly_usd).toBe(45);
		expect(sent.at(-1)?.summary).toContain("撤销");
		t.svc.applyConfirmed(r.proposal_id, "telegram_confirm");
		expect(t.svc.config().limits.monthly_usd).toBe(30);
		expect(readChanges(t.home).at(-1)).toMatchObject({
			source: "undo",
			undo_of: readChanges(t.home)[0]?.id,
		});
	});
});

describe("config_undo", () => {
	async function twoApplied() {
		const t = setup();
		const a = await t.propose(limits(40));
		await apply(t, a.proposal_id);
		const b = await t.propose(limits(50));
		await apply(t, b.proposal_id);
		return t;
	}

	test("undoes the latest change, then the one before", async () => {
		const t = await twoApplied();
		const [first, second] = readChanges(t.home);
		const r1 = await undo(t);
		expect(r1.status).toBe("undone");
		expect(r1.undid.change_id).toBe(second?.id);
		expect(t.svc.config().limits.monthly_usd).toBe(40);
		const r2 = await undo(t);
		expect(r2.undid.change_id).toBe(first?.id);
		expect(t.svc.config().limits.monthly_usd).toBe(30);
		// The first change created the file; undoing it removes it again.
		expect(yaml(t, "limits")).toBeNull();
		const ch = readChanges(t.home);
		expect(ch.map((c) => [c.source, c.undo_of])).toEqual([
			["proposal", undefined],
			["proposal", undefined],
			["undo", second?.id],
			["undo", first?.id],
		]);
		// Nothing left to undo.
		expect((await codeOf(undo(t)))?.[0]).toBe("invalid_args");
	});

	test("is refused when the file changed after that change", async () => {
		const t = await twoApplied();
		writeFileSync(join(t.home, "config", "limits.yaml"), "monthly_usd: 60\n");
		const r = await codeOf(undo(t));
		expect(r?.[0]).toBe("failed");
		expect(r?.[2]).toContain("之后还有改动");
		expect(readFileSync(join(t.home, "config", "limits.yaml"), "utf8")).toBe(
			"monthly_usd: 60\n",
		);
	});

	test("an explicit older change behind a newer one is refused", async () => {
		const t = await twoApplied();
		const [first] = readChanges(t.home);
		const r = await codeOf(undo(t, first?.id));
		expect(r?.[2]).toContain("请先撤销更新的那条");
	});

	test("a recorded hand edit can be undone", async () => {
		const t = await twoApplied();
		writeFileSync(join(t.home, "config", "limits.yaml"), "monthly_usd: 60\n");
		t.svc.checkManualEdits();
		const r = await undo(t);
		expect(r.undid.source).toBe("manual_edit");
		expect(t.svc.config().limits.monthly_usd).toBe(50);
	});

	test("an unknown or undo change id is invalid_args", async () => {
		const t = await twoApplied();
		expect((await codeOf(undo(t, "change_nope")))?.[0]).toBe("invalid_args");
		const r = await undo(t);
		expect((await codeOf(undo(t, r.change_id)))?.[0]).toBe("invalid_args");
	});
});

describe("config_history and config_show", () => {
	test("history is newest first, limited, with short diffs", async () => {
		const t = setup();
		for (const n of [31, 32, 33]) {
			const p = await t.propose(limits(n));
			await apply(t, p.proposal_id);
		}
		const h = (await t.call("config_history", { limit: 2 })) as {
			changes: Loose[];
		};
		expect(h.changes).toHaveLength(2);
		expect(h.changes[0]?.diff).toContain("+monthly_usd: 33");
		expect(h.changes[1]?.diff).toContain("+monthly_usd: 32");
		expect(h.changes[0]).not.toHaveProperty("before");
		expect(h.changes[0]).not.toHaveProperty("after");
		for (const c of h.changes)
			expect(String(c.diff).split("\n").length).toBeLessThanOrEqual(21);
		const f = (await t.call("config_history", { file: "schedules" })) as {
			changes: unknown[];
		};
		expect(f.changes).toEqual([]);
	});

	test("show summarises the config without the full chat id", async () => {
		const t = setup({
			files: {
				push: "channels:\n  telegram: {vault_entry: telegram_bot, chat_id: '987654321'}\n",
			},
		});
		t.svc.store.load();
		const p = await t.propose(brief);
		await apply(t, p.proposal_id);
		const pending = await t.propose(limits(40));
		const s = (await t.call("config_show", {})) as Loose;
		const text = JSON.stringify(s);
		expect(text).not.toContain("987654321");
		expect(text).toContain("4321");
		expect(s.push.summary.join("\n")).toContain("已绑定");
		expect(s.schedules.items[0]).toMatchObject({
			id: "morning",
			describe: "工作日 08:00",
		});
		expect(s.schedules.items[0].next_run.local).toBe("2026-12-04 08:00");
		// plan 6 F3: this month's spend, with refs, and the run harness
		expect(s.limits.spent_this_month).toMatchObject({
			month: "2026-12",
			total_usd: { value: "0.00" },
			remaining_usd: { value: "30.00" },
			estimated: true,
		});
		expect(s.limits.spent_this_month.total_usd.ref).toMatch(
			/^spend:2026-12@.+:total_usd$/,
		);
		expect(s.limits.summary.join("\n")).toContain("本月（2026-12）已花 $0.00");
		expect(s.limits.summary.join("\n")).toContain("无人值守运行用 claude");
		expect(
			s.pending_proposals.map((x: { proposal_id: string }) => x.proposal_id),
		).toEqual([pending.proposal_id]);
		const only = (await t.call("config_show", {
			targets: ["limits"],
		})) as Record<string, unknown>;
		expect(only).toHaveProperty("limits");
		expect(only).not.toHaveProperty("schedules");
	});

	test("show reports a file broken by hand", async () => {
		const t = setup({ files: { limits: "monthly_usd: abc\n" } });
		t.svc.store.load();
		const s = (await t.call("config_show", {})) as Loose;
		expect(s.errors[0].file).toBe("limits");
	});
});

describe("token callers", () => {
	test.each(["config_apply", "config_undo", "config_history", "config_show"])(
		"%s is refused with -32002",
		async (name) => {
			const t = setup();
			const r = await codeOf(t.call(name, {}, ["config"]));
			expect(r?.slice(0, 2)).toEqual(["forbidden", -32002]);
		},
	);
});
