import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOL_SPECS, zBacktestRule, zConfigChange } from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import {
	configTargets,
	explicitTickers,
	MOCK_TICKERS,
	readSkills,
	SKILLS_DIR,
	unknownTools,
} from "./skills-helpers.js";

const core = (): string =>
	readFileSync(join(SKILLS_DIR, "houseview/SKILL.md"), "utf8");

const ruleReference = (): string =>
	readFileSync(join(SKILLS_DIR, "backtest/rule-reference.md"), "utf8");

const readingEarnings = (): string =>
	readFileSync(join(SKILLS_DIR, "event-impact/reading-earnings.md"), "utf8");

const skillBody = (dir: string): string =>
	readSkills().find((s) => s.dir === dir)?.body ?? "";

/** The contents of every ```yaml fenced block. */
const yamlBlocks = (md: string): string[] =>
	[...md.matchAll(/^```yaml\r?\n([\s\S]*?)^```$/gm)].map((m) => m[1] as string);

describe("skills", () => {
	test("every skill has valid frontmatter", () => {
		const skills = readSkills();
		expect(skills.map((s) => s.dir)).toEqual(
			expect.arrayContaining([
				"houseview",
				"portfolio",
				"backtest",
				"brief",
				"event-impact",
				"config",
				"connect",
			]),
		);
		for (const s of skills) {
			expect(s.name, s.dir).toBe(s.dir);
			expect(s.description.trim().length, s.dir).toBeGreaterThan(0);
			expect(s.description.length, s.dir).toBeLessThanOrEqual(500);
		}
	});

	test("tool-name check flags unknown tools", () => {
		expect(
			unknownTools(
				"用 `portfolio_get` 和 `portfolio_changes(from, to)`，别用 `portfolio_nope`",
			),
		).toEqual(["portfolio_nope"]);
		// plan 6 groups are checked too; config_propose targets are not tools but allowed
		expect(
			unknownTools(
				"`config_propose`、`vault_list`、`connector_test`、`push_test`、`spend_summary`、`runs_list`、`vault_grant`、`connector_install`；不是 `config_set`、`vault_read`、`runs_rerun`",
			),
		).toEqual(["config_set", "runs_rerun", "vault_read"]);
		expect(configTargets()).toEqual(
			expect.arrayContaining([
				"vault_grant",
				"vault_revoke",
				"connector_install",
			]),
		);
	});

	test("skills only name tools that exist", () => {
		for (const s of readSkills())
			expect(unknownTools(s.body), s.dir).toEqual([]);
	});

	test("ticker extraction sees close/open/series/asset/ref forms", () => {
		expect(
			explicitTickers(
				'close("KO") open(\'JPM\') series("yahoo:ZZZ:close") asset: TSLA `pf:2026-11-30T14%3A30%3A00Z:AAPL:weight` `pos:acc-1:2026-11-30:MSFT:units` `chg:2026-11-01:2026-11-30:QQQ:unitsDelta`',
			),
		).toEqual(["AAPL", "JPM", "KO", "MSFT", "QQQ", "TSLA", "ZZZ"]);
	});

	test("skills only use mock tickers", () => {
		const allowed = new Set<string>(MOCK_TICKERS);
		for (const s of readSkills())
			for (const t of explicitTickers(s.body))
				expect(allowed.has(t), `${s.dir}: ${t}`).toBe(true);
	});

	test("core skill carries the sources format", () => {
		const text = core();
		expect(text).toContain("出处：");
		// the ref exactly as portfolio_get emits it (the timestamp is URI-encoded)
		expect(text).toContain("- 4.2%：`pf:2026-11-30T14%3A30%3A00Z:JPM:weight`");
		expect(text).toContain(
			"- 1,234.50 美元：`pos:acc-1:2026-11-30:JPM:units` × `pos:acc-1:2026-11-30:JPM:price`",
		);
		expect(text).toContain(
			"- 2,345.67 美元：`pf:2026-11-30T14%3A30%3A00Z:KO:marketValue` × 10%",
		);
		expect(text).toContain("表达式里只写 ref 和数字");
	});

	test("core skill tells the agent what to do when Houseview is not running", () => {
		const text = core();
		expect(text).toContain("houseview daemon start");
		expect(text).toContain("houseview daemon install");
	});
	test("core skill does not blame the service for a call the host did not approve", () => {
		const text = core();
		const section = /## 工具调用没被批准\n([\s\S]*?)(?=\n## )/.exec(text)?.[1];
		expect(section).toBeDefined();
		expect(section).toContain("approval policy is never");
		expect(section).toContain("不要说 Houseview 没在运行");
		expect(section).toContain("codex exec");
		expect(section).not.toContain("houseview daemon start");
	});

	test("core skill states the boundaries", () => {
		const text = core();
		for (const p of [
			"不提供买卖建议",
			"永远不下单",
			"不执行",
			"先预览",
			"确认后才生效",
		])
			expect(text, p).toContain(p);
	});

	test("portfolio_changes description explains the one-day lag", () => {
		const spec = TOOL_SPECS.find((t) => t.name === "portfolio_changes");
		expect(spec?.description).toContain("第二天早上同步后才可见");
		expect(spec?.description).toContain(
			"返回两个日期之间每个标的的持仓数量变化和市值变化。",
		);
	});

	test("backtest examples are valid rules", () => {
		const blocks = yamlBlocks(ruleReference());
		expect(blocks.length).toBeGreaterThanOrEqual(3);
		for (const b of blocks)
			expect(() => zBacktestRule.parse(parse(b)), b).not.toThrow();
	});

	test("backtest rule reference names real tools and mock tickers only", () => {
		const text = ruleReference();
		expect(unknownTools(text)).toEqual([]);
		const allowed = new Set<string>(MOCK_TICKERS);
		for (const t of explicitTickers(text)) expect(allowed.has(t), t).toBe(true);
		for (const id of ["yahoo:KO:close_raw", "fred:FRGEXPUSM649NCIS"])
			expect(text, id).toContain(id);
	});

	test("backtest skill covers the flow", () => {
		const body = readSkills().find((s) => s.dir === "backtest")?.body ?? "";
		for (const p of [
			"backtest_run",
			"backtest_sweep",
			"series_search",
			"结论不可靠",
			"确认",
			"rule-reference.md",
			"split.train_end",
			"先预览规则",
			"确认后才生效",
		])
			expect(body, p).toContain(p);
	});

	test("brief covers sources and ranking", () => {
		const body = skillBody("brief");
		for (const p of [
			"portfolio_get",
			"news_query",
			"calendar_query",
			"series_query",
			"按重要程度",
			"查不到",
			"YYYY-MM-DDTHH:MM:SSZ",
			"Nasdaq",
			"先预览",
			"确认后才生效",
		])
			expect(body, p).toContain(p);
		// macro series ids exactly as series_query takes them
		for (const id of ["CPIAUCSL", "UNRATE", "PAYEMS", "FEDFUNDS", "DGS10"])
			expect(body, id).toContain(`fred:${id}`);
	});

	test("event-impact quantifies with refs", () => {
		const body = skillBody("event-impact");
		for (const p of [
			"portfolio_get",
			"news_query",
			"series_query",
			"公式",
			"ref",
			"reading-earnings.md",
			"sec_edgar",
			"不提供买卖建议",
		])
			expect(body, p).toContain(p);
	});

	test("core skill routes configuration and connection requests", () => {
		const text = core();
		for (const p of [
			"`config` 技能",
			"`connect` 技能",
			"config_propose",
			"config_apply",
			"config_undo",
			"只推送、不下单",
			"只统计 Houseview 自己在后台启动的运行",
		])
			expect(text, p).toContain(p);
		// the plan-5 placeholder is gone now that the tools exist
		expect(text).not.toContain("还没上线的功能");
		expect(text).not.toContain("这一版还不能通过对话设置");
	});

	test("no skill still says configuration is not available yet", () => {
		for (const s of readSkills()) {
			expect(s.body, s.dir).not.toContain("还没上线的功能");
			expect(s.body, s.dir).not.toContain("规则提醒还没上线");
			expect(s.body, s.dir).not.toContain("还不能通过对话设置");
		}
	});

	test("config skill: propose, relay the preview, wait for the user, then apply", () => {
		const body = skillBody("config");
		for (const p of [
			"config_propose",
			"preview.summary",
			"原样",
			"next_runs",
			"估算",
			"uses_quota",
			"⚠ 放宽",
			"等用户明确确认",
			"不要替用户确认",
			"config_apply",
			"awaiting_confirmation",
			"Telegram",
			"config_show",
			"pending_proposals",
			"config_history",
			"config_undo",
			"spend_summary",
			"只统计 Houseview 自己在后台启动的运行",
			"runs_list",
			"push_test",
			"backtest_run",
			"rule-reference.md",
			"不会下单",
			"event_alerts",
			"会用你的额度",
		])
			expect(body, p).toContain(p);
	});

	test("config skill's change examples are valid config_propose changes", () => {
		const body = skillBody("config");
		// the inline `{target: ...}` examples, read as YAML flow maps
		const examples = [...body.matchAll(/`(\{target: [^`]+\})`/g)].map(
			(m) => m[1] as string,
		);
		expect(examples.length).toBeGreaterThanOrEqual(6);
		for (const e of examples) {
			const v = parse(e.replace(/\.\.\./g, "")) as Record<string, unknown>;
			// partial on purpose (placeholders), so only the target and op must fit
			const targets = configTargets();
			expect(targets, e).toContain(v.target);
		}
		const full = {
			target: "rules",
			op: "upsert",
			item: {
				id: "ko-ma120",
				asset: "KO",
				signal: 'close("KO") < sma(close("KO"), 120)',
				notify: "flip",
			},
		};
		expect(() => zConfigChange.parse(full)).not.toThrow();
		expect(body).toContain('`close("KO") < sma(close("KO"), 120)`');
		expect(body).toContain('`pct_change(close("BTC"), 1) < -0.08`');
	});

	test("connect skill: secrets never in chat, Telegram binding, connectors", () => {
		const body = skillBody("connect");
		for (const p of [
			"不复述",
			"发给了模型厂商",
			"作废",
			"vault_input_link",
			'vault_input_link(name: "telegram_bot", kind: "connector_key", for_connector: "telegram")',
			"for_connector",
			"默认不勾",
			"vault_grant",
			"vault_list",
			"有没有用户名",
			"vault_view_link",
			"ssh_hint",
			"vault_delete",
			"reminder",
			"BotFather",
			"/start",
			"pending_proposals",
			"push_test",
			"只读权限",
			"不要开交易和提现权限",
			"模拟",
			"connector_propose",
			"connector_test",
			"connector_install",
			"Python 标准库",
			"HTTPS（443 端口）",
			"agent:<连接器 id>",
			"houseview unlock",
			"houseview vault init",
		])
			expect(body, p).toContain(p);
	});

	test("earnings reading method names the filing parts, real tools and mock tickers only", () => {
		const text = readingEarnings();
		for (const p of ["Item 2.02", "99.1", "营收", "EPS", "指引", "原文"])
			expect(text, p).toContain(p);
		expect(unknownTools(text)).toEqual([]);
		const allowed = new Set<string>(MOCK_TICKERS);
		for (const t of explicitTickers(text)) expect(allowed.has(t), t).toBe(true);
	});
});
