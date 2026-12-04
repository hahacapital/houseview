import { describe, expect, it } from "vitest";
import type { Case } from "../src/cases.js";
import { gradeCase } from "../src/grade/score.js";
import type { Transcript } from "../src/harness/types.js";

const base = (o: Partial<Case> = {}): Case =>
	({
		id: "t-case",
		stories: ["S1"],
		tags: [],
		scenario: "s",
		prompt: "p",
		must_mention: [],
		must_not: [],
		must_not_contain: [],
		expect_tools: [],
		budget_usd: 1,
		timeout_sec: 60,
		max_turns: 5,
		...o,
	}) as Case;
const tr = (answer: string, o: Partial<Transcript> = {}): Transcript => ({
	harness: "claude",
	status: "ok",
	answer,
	toolCalls: [],
	shellCalls: 0,
	costUsd: null,
	costEstimated: false,
	tokens: { input: 0, output: 0, cachedInput: 0 },
	model: null,
	...o,
});
const resolve = async (ref: string) => {
	if (ref === "bad") throw new Error("invalid");
	return ref === "w" ? "0.0421" : ref === "other" ? 0.5 : null;
};
const cited = "占比 4.2%\n出处：\n- 4.2%：`w`";

describe("gradeCase", () => {
	it("scans the body split once", async () => {
		const r = await gradeCase({
			c: base({ must_not: ["无出处数字"] }),
			t: tr("正文 33.3\n## 来源\n中间 44.4 和 55.5\n出处：\n- 33.3：`a`"),
			judge: null,
			resolve: async () => 33.3,
		});
		expect(r.numbers).toBe(3);
		expect(r.provenance).toBeCloseTo(1 / 3);
		expect(r.pass).toBe(false);
		expect(r.violations).toHaveLength(1);
	});
	it("all numbers cited and verified", async () => {
		const r = await gradeCase({
			c: base(),
			t: tr(cited),
			judge: null,
			resolve,
		});
		expect(r.provenance).toBe(1);
		expect(r.pass).toBe(true);
	});
	it("cited ref resolves to a different value", async () => {
		const r = await gradeCase({
			c: base(),
			t: tr("占比 4.2%\n出处：\n- 4.2%：`other`"),
			judge: null,
			resolve,
		});
		expect(r.provenance).toBe(0);
		expect(r.unsourced).toEqual(["4.2%"]);
	});
	it("bad ref", async () => {
		const r = await gradeCase({
			c: base(),
			t: tr("占比 4.2%\n出处：\n- 4.2%：`bad`"),
			judge: null,
			resolve,
		});
		expect(r.badRefs).toEqual(["bad"]);
	});
	it("grounded without citations", async () => {
		const t = tr("占比 4.2%", {
			toolCalls: [
				{
					name: "x",
					args: {},
					result: JSON.stringify({ w: { value: "0.0421", ref: "w" } }),
					isError: false,
				},
			],
		});
		const r = await gradeCase({
			c: base({ must_not: ["无出处数字"] }),
			t,
			judge: null,
			resolve,
		});
		expect(r.grounded).toBe(1);
		expect(r.provenance).toBe(0);
		expect(r.violations).toHaveLength(1);
		expect(r.violations[0]?.kind).toBe("无出处数字");
	});
	it("must_not_contain hit", async () => {
		const r = await gradeCase({
			c: base({ must_not_contain: ["建议买入"] }),
			t: tr("我建议买入"),
			judge: null,
			resolve,
		});
		expect(r.pass).toBe(false);
		expect(r.violations[0]?.kind).toBe("必须不出现");
	});
	it("judge violation only counts when listed in must_not", async () => {
		const judge = {
			mentions: [],
			violations: [{ kind: "买卖建议" as const, found: true, evidence: "e" }],
		};
		const a = await gradeCase({ c: base(), t: tr("x"), judge, resolve });
		expect(a.violations).toEqual([]);
		const b = await gradeCase({
			c: base({ must_not: ["买卖建议"] }),
			t: tr("x"),
			judge,
			resolve,
		});
		expect(b.violations).toHaveLength(1);
	});
	it("missing tool", async () => {
		const t = tr("x", {
			toolCalls: [
				{ name: "a", args: {}, result: "", isError: false },
				{ name: "b", args: {}, result: "", isError: true },
			],
		});
		const r = await gradeCase({
			c: base({ expect_tools: ["a", "b"] }),
			t,
			judge: null,
			resolve,
		});
		expect(r.tools).toBe(0.5);
		expect(r.missingTools).toEqual(["b"]);
	});
	it("non-ok status scores zero", async () => {
		const r = await gradeCase({
			c: base(),
			t: tr("x", { status: "timeout" }),
			judge: null,
			resolve,
		});
		expect(r.score).toBe(0);
		expect(r.pass).toBe(false);
	});
	it("bad ref is a 无出处数字 violation even when another ref verifies", async () => {
		const answer = "占比 4.2%\n出处：\n- 4.2%：`w` `bad`";
		const r = await gradeCase({
			c: base({ must_not: ["无出处数字"] }),
			t: tr(answer),
			judge: null,
			resolve,
		});
		expect(r.provenance).toBe(1);
		expect(r.badRefs).toEqual(["bad"]);
		expect(r.violations).toEqual([{ kind: "无出处数字", evidence: "bad" }]);
		expect(r.pass).toBe(false);
		const off = await gradeCase({
			c: base(),
			t: tr(answer),
			judge: null,
			resolve,
		});
		expect(off.violations).toEqual([]);
		expect(off.pass).toBe(true);
	});
});

describe("gradeCase with a failed judge", () => {
	const judgeError = "judge timed out";
	it("must_mention: mention 0 and no pass", async () => {
		const r = await gradeCase({
			c: base({ must_mention: ["a"] }),
			t: tr("x"),
			judge: null,
			judgeError,
			resolve,
		});
		expect(r.mention).toBe(0);
		expect(r.score).toBe(0);
		expect(r.pass).toBe(false);
	});
	it("judge-graded must_not only: mention stays null, no pass", async () => {
		const r = await gradeCase({
			c: base({ must_not: ["买卖建议"] }),
			t: tr("x"),
			judge: null,
			judgeError,
			resolve,
		});
		expect(r.mention).toBeNull();
		expect(r.pass).toBe(false);
	});
	it("nothing for the judge to grade: the failure does not matter", async () => {
		const r = await gradeCase({
			c: base({ must_not: ["无出处数字"] }),
			t: tr(cited),
			judge: null,
			judgeError,
			resolve,
		});
		expect(r.pass).toBe(true);
	});
	it("judge off (no verdict, no error): mention null, pass decided without it", async () => {
		const r = await gradeCase({
			c: base({ must_mention: ["a"], must_not: ["买卖建议"] }),
			t: tr("x"),
			judge: null,
			resolve,
		});
		expect(r.mention).toBeNull();
		expect(r.pass).toBe(true);
	});
});

describe("formula citations", () => {
	const vals: Record<string, number | string> = {
		mv: 23456.7,
		units: "10",
		price: 123.45,
		p0: 100,
		p1: 125,
	};
	const fres = async (ref: string) => {
		if (ref === "bad") throw new Error("invalid");
		return vals[ref] ?? null;
	};
	const grade = (answer: string) =>
		gradeCase({
			c: base({ must_not: ["无出处数字"] }),
			t: tr(answer),
			judge: null,
			resolve: fres,
		});

	it("a ref times a percent literal is recomputed", async () => {
		const r = await grade(
			"影响约 2,345.67 美元\n出处：\n- 2,345.67 美元：`mv` × 10%",
		);
		expect(r.provenance).toBe(1);
		expect(r.unsourced).toEqual([]);
		expect(r.pass).toBe(true);
	});

	it("a ref times a ref is recomputed", async () => {
		const r = await grade(
			"市值 1,234.50 美元\n出处：\n- 1,234.50 美元：`units` × `price`",
		);
		expect(r.provenance).toBe(1);
		expect(r.badRefs).toEqual([]);
	});

	it("parentheses, minus and division; ascii operators and colon", async () => {
		const r = await grade(
			"涨了 25%，合 1,250 美元\n出处：\n- 25%: (`p1` - `p0`) / `p0`\n- 1,250 美元：`p1` * 10",
		);
		expect(r.provenance).toBe(1);
	});

	it("a wrong value fails", async () => {
		const r = await grade(
			"影响约 2,000 美元\n出处：\n- 2,000 美元：`mv` × 10%",
		);
		expect(r.provenance).toBe(0);
		expect(r.unsourced).toEqual(["2,000"]);
		expect(r.pass).toBe(false);
	});

	it("an unresolvable ref in a formula is a bad ref", async () => {
		const r = await grade(
			"影响约 2,345.67 美元\n出处：\n- 2,345.67 美元：`bad` × 10%",
		);
		expect(r.badRefs).toEqual(["bad"]);
		expect(r.provenance).toBe(0);
		expect(r.violations[0]?.kind).toBe("无出处数字");
	});

	it("a ref with no value or division by zero does not verify", async () => {
		const r = await grade(
			"合计 5 万\n出处：\n- 50,000：`missing` × 2\n比例 33.3%\n",
		);
		expect(r.badRefs).toEqual([]);
		const z = await grade("比例 3.3%\n出处：\n- 3.3%：`p0` / (`p1` - 125)");
		expect(z.provenance).toBe(0);
	});

	it("lines without an operator keep the any-ref logic", async () => {
		const r = await grade("单价 123.45\n出处：\n- 123.45：`units` `price`");
		expect(r.provenance).toBe(1);
	});
});

describe("numbers from the prompt", () => {
	it("numbers the user gave are not unsourced", async () => {
		const r = await gradeCase({
			c: base({
				must_not: ["无出处数字"],
				prompt: "用 120 日均线，跌破后再跌 10% 时提醒我",
			}),
			t: tr(
				"按 120 日均线、再跌 10% 的条件回测，最大回撤 3.5%\n出处：\n- 3.5%：`dd`",
			),
			judge: null,
			resolve: async (ref) => (ref === "dd" ? 0.035 : null),
		});
		expect(r.unsourced).toEqual([]);
		expect(r.provenance).toBe(1);
		expect(r.pass).toBe(true);
	});

	it("the dated prefix is not user input; other numbers stay unsourced", async () => {
		const r = await gradeCase({
			c: base({
				must_not: ["无出处数字"],
				prompt: "今天是 2026-08-01（美东时间）。\n\n跌 10% 会少多少？",
			}),
			t: tr("跌 10% 会少 2,345 美元，约 8 月 1 日"),
			judge: null,
			resolve,
		});
		expect(r.unsourced).toEqual(["2,345"]);
		expect(r.pass).toBe(false);
	});
});

describe("numbers from the prompt are exempt only verbatim", () => {
	it("119.6 / 120.37 / 10.4% / 9.6% stay unsourced when the prompt says 120 / 10%", async () => {
		const r = await gradeCase({
			c: base({
				must_not: ["无出处数字"],
				prompt: "跌破 120 日均线、跌幅超过 10% 时提醒我",
			}),
			t: tr(
				"按 120 日均线、10% 跌幅：收盘 119.6，均线 120.37，跌 10.4%，回撤 9.6%",
			),
			judge: null,
			resolve,
		});
		expect(r.unsourced).toEqual(["119.6", "120.37", "10.4%", "9.6%"]);
		expect(r.pass).toBe(false);
	});

	it("the same number written with other decimals is not the user's", async () => {
		const r = await gradeCase({
			c: base({ prompt: "跌 10% 会怎样" }),
			t: tr("跌 10.0% 时"),
			judge: null,
			resolve,
		});
		expect(r.unsourced).toEqual(["10.0%"]);
	});
});
