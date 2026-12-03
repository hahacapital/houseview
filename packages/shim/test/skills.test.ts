import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOL_SPECS } from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import {
	explicitTickers,
	MOCK_TICKERS,
	readSkills,
	SKILLS_DIR,
} from "./skills-helpers.js";

const TOOL_NAME =
	/^(portfolio|transactions|reconcile|series|news|calendar|backtest)_[a-z_]+$/;

const core = (): string =>
	readFileSync(join(SKILLS_DIR, "houseview/SKILL.md"), "utf8");

describe("skills", () => {
	test("every skill has valid frontmatter", () => {
		const skills = readSkills();
		expect(skills.map((s) => s.dir)).toEqual(
			expect.arrayContaining(["houseview", "portfolio"]),
		);
		for (const s of skills) {
			expect(s.name, s.dir).toBe(s.dir);
			expect(s.description.trim().length, s.dir).toBeGreaterThan(0);
			expect(s.description.length, s.dir).toBeLessThanOrEqual(500);
		}
	});

	test("skills only name tools that exist", () => {
		const known = new Set(TOOL_SPECS.map((t) => t.name));
		for (const s of readSkills()) {
			const named = [...s.body.matchAll(/`([^`\n]+)`/g)]
				.map((m) => (m[1] as string).replace(/\(.*$/, "").trim())
				.filter((n) => TOOL_NAME.test(n));
			for (const n of named) expect(known.has(n), `${s.dir}: ${n}`).toBe(true);
		}
	});

	test("ticker extraction sees close/open/series/asset/ref forms", () => {
		expect(
			explicitTickers(
				'close("KO") open(\'JPM\') series("yahoo:ZZZ:close") asset: TSLA `pf:2026-11-30T14%3A30%3A00Z:AAPL:weight` `pos:acc-1:2026-11-30:MSFT:units`',
			),
		).toEqual(["AAPL", "JPM", "KO", "MSFT", "TSLA", "ZZZ"]);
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
});
