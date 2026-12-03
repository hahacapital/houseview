import { describe, expect, it } from "vitest";
import {
	extractNumbers,
	matchesValue,
	numericLeaves,
	sameNumber,
	splitSources,
} from "../src/grade/numbers.js";

const one = (s: string) => {
	const t = extractNumbers(s)[0];
	if (!t) throw new Error("no token");
	return t;
};
const v = (s: string) => extractNumbers(s).map((t) => t.raw);

describe("extractNumbers", () => {
	it("extracts per the rules", () => {
		expect(v("总市值 12,345.67 美元，占 4.2%")).toEqual(["12,345.67", "4.2%"]);
		expect(v("下跌 -3.5 %")).toEqual(["-3.5 %"]);
		expect(v("约 1.2万 元，市值 3亿")).toEqual(["1.2万", "3亿"]);
		expect(v("2026-11-30 收盘，2026年3月16日，09:30")).toEqual([]);
		expect(v("S10、MA120、H100、8-K、2026Q3、Q3")).toEqual([]);
		expect(v("1. 第一条\n2) 第二条\n3、第三条")).toEqual([]);
		expect(v("持有 3 个账户，共 25 股")).toEqual(["25"]);
		expect(v("在 2024 年拆股")).toEqual([]);
		expect(v("`pf:x` 以及 ```\n99.9\n```")).toEqual([]);
		expect(v("营收 1.5B，净利 300M")).toEqual(["1.5B", "300M"]);
	});
	it("records decimals, scale, percent", () => {
		const t = one("1,234.50万");
		expect(t).toMatchObject({
			value: 1234.5,
			decimals: 2,
			scale: 1e4,
			percent: false,
		});
	});
	it("ignores the sources section", () => {
		expect(v("正文 4.2%\n出处：\n- 99.5%：`a`")).toEqual(["4.2%"]);
	});
});

describe("review fixes", () => {
	it("fullwidth percent", () => {
		expect(v("占 4.2％")).toEqual(["4.2％"]);
		const a = one("占 4.2％");
		expect(a.percent).toBe(true);
		expect(sameNumber(a, one("4.2%"))).toBe(true);
		expect(v("降 3 ％")).toEqual(["3 ％"]);
	});
	it("letter-hyphen identifiers", () => {
		expect(v("COVID-19 和 A-120")).toEqual([]);
	});
	it("dates written with spaces around CJK units (smoke run)", () => {
		expect(v("截至 3 月 15 日，12 月 1 日起，2026 年")).toEqual([]);
		expect(v("持有 25 股，共 13 天")).toEqual(["25", "13"]);
	});
	it("digits inside URLs (smoke run)", () => {
		expect(
			v(
				"看 [原文](https://www.sec.gov/Archives/edgar/data/21344/000155278126000567/e26458_ko-8k.htm) 和 http://x.com/a/12345 ，涨 12.5%",
			),
		).toEqual(["12.5%"]);
		expect(v("见 https://x.com/a的数据显示12%")).toEqual(["12%"]);
	});
	it("compound 万亿 is one token at 1e12", () => {
		expect(v("美国 GDP 约 29.7 万亿美元")).toEqual(["29.7 万亿"]);
		const t = one("约29.7万亿");
		expect(t).toMatchObject({ raw: "29.7万亿", value: 29.7, scale: 1e12 });
		expect(matchesValue(t, 29.7e12)).toBe(true);
		expect(matchesValue(t, 29.7e8)).toBe(false);
	});
	it("SEC item numbers and 24/7 are not numbers", () => {
		expect(v("8-K 的 Item 5.02 和 Item 2.02，ITEM 7.01")).toEqual([]);
		expect(v("Items 1.01 and 9.01")).toEqual([]);
		expect(v("24/7 在线，涨 12.5%")).toEqual(["12.5%"]);
		expect(v("比例 24/70")).toEqual(["24", "70"]);
	});
	it("fenced heading is not the cut point", () => {
		expect(v("答 12.5\n```\n出处：\n```\n后面 88.8")).toEqual(["12.5", "88.8"]);
		expect(
			splitSources("答\n```\n出处：\n- 1.5：`a`\n```\n").citations,
		).toEqual([]);
	});
});

describe("year-less month-day dates (R13)", () => {
	it("masks plausible MM-DD / M-D / MM/DD", () => {
		expect(v("最近一次对账（2026-11-30，和 11-29 比）")).toEqual([]);
		expect(v("12-01 到 1-5 之间，还有 11/29 和 12/31")).toEqual([]);
		expect(v("11-29日收盘")).toEqual([]);
	});
	it("keeps what is not a month-day", () => {
		expect(v("区间 13-40")).toEqual(["13", "40"]);
		expect(v("区间 120-150")).toEqual(["120", "150"]);
		expect(v("11-32")).toEqual(["11", "32"]);
		expect(v("买了 10-20 笔，共 11-29 个")).toEqual(["20", "11", "29"]);
		expect(v("占 11-29%")).toEqual(["11", "29%"]);
		expect(v("111-29 和 11-299")).toEqual(["111", "29", "11", "299"]);
		expect(v("1-11-29")).toEqual(["11", "29"]);
		expect(v("比例 29.5-11")).toEqual(["29.5", "11"]);
	});
});

describe("matchesValue", () => {
	it("compares at displayed precision", () => {
		const p = one("4.2%");
		expect(matchesValue(p, 0.0421)).toBe(true);
		expect(matchesValue(p, 0.0426)).toBe(false);
		const d = one("下跌 5%");
		expect(matchesValue(d, -0.05)).toBe(true);
		const w = one("1.2万");
		expect(matchesValue(w, 12049)).toBe(true);
		expect(matchesValue(w, 12551)).toBe(false);
	});
});

describe("sameNumber", () => {
	it("rounds to fewer decimals and needs same percent flag", () => {
		const a = one("4.2%");
		const b = one("4.20%");
		const c = one("4.2");
		const e = one("4.3%");
		expect(sameNumber(a, b)).toBe(true);
		expect(sameNumber(a, c)).toBe(false);
		expect(sameNumber(a, e)).toBe(false);
	});
});

describe("numericLeaves", () => {
	it("walks numbers and numeric strings", () => {
		expect(
			numericLeaves({ a: { value: "0.0421", ref: "x:1" }, b: [1.5, "n/a"] }),
		).toEqual([0.0421, 1.5]);
	});
});

describe("splitSources", () => {
	const ans =
		"正文 4.2%\n\n出处：\n- 4.2%：`pf:2026-11-30T14:30:00Z:JPM:weight`\n- 1,234.50 美元：`pos:acc-1:2026-11-30:JPM:units` `pos:acc-1:2026-11-30:JPM:price`\n";
	it("parses citations", () => {
		const { body, citations } = splitSources(ans);
		expect(citations).toHaveLength(2);
		expect(citations[1]?.refs).toHaveLength(2);
		expect(citations[1]?.number?.raw).toBe("1,234.50");
		expect(citations[0]?.number?.raw).toBe("4.2%");
		expect(body).not.toContain("出处");
		expect(body).not.toContain("pf:");
	});
	it("no heading", () => {
		expect(splitSources("纯正文 5%")).toEqual({
			body: "纯正文 5%",
			citations: [],
		});
	});
});

describe("parseFormula / evalFormula", () => {
	it("parses refs, literals with commas and percents, and operators", async () => {
		const { parseFormula, evalFormula, formulaRefs } = await import(
			"../src/grade/formula.js"
		);
		const f = parseFormula("`a` × 10% + 1,000 ÷ (`b` − 2)");
		if (!f) throw new Error("not parsed");
		expect(formulaRefs(f)).toEqual(["a", "b"]);
		expect(
			evalFormula(
				f,
				new Map([
					["a", 50],
					["b", 12],
				]),
			),
		).toBeCloseTo(105);
		expect(
			evalFormula(parseFormula("-`a` * (2 + 3)") ?? f, new Map([["a", 2]])),
		).toBe(-10);
		// no operator, trailing prose, or junk: not a formula
		for (const s of [
			"`a`",
			"`a` `b`",
			"`a` × 2（据报道）",
			"约 `a` × 2",
			"",
			"`a` ×",
			"(`a`",
		])
			expect(parseFormula(s), s).toBeNull();
		expect(parseFormula(" `a` × 2。 ")).not.toBeNull();
	});
});
