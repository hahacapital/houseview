import type { NumberUse } from "@houseview/protocol";
import { describe, expect, test } from "vitest";
import { CUT_MARK, fitInputs } from "../src/orchestrator/prompt-fit.js";
import { bigData, text } from "./support/big-step-data.js";

const size = (lines: string[]) => lines.reduce((n, l) => n + l.length + 1, 0);

const ref = (step: string, i: number) =>
	`series:yahoo:${step.toUpperCase()}${i}:close_raw@2026-12-01#v=;asof=2026-12-02T00:00:00Z`;

function numbers(per: number): [string, NumberUse[]][] {
	return ["macro", "stock", "news"].map((id) => [
		id,
		Array.from({ length: per }, (_, i) => ({
			value: `${i}.25`,
			ref: ref(id, i),
		})),
	]);
}

describe("fitInputs (backlog #93)", () => {
	test("inputs that fit are given as before: data pretty-printed, numbers compact", () => {
		const data = { stock: { summary: "上涨", symbols: [] } };
		const nums = numbers(1);
		const r = fitInputs(data, nums, 20_000);
		expect(r.trimmed).toBe(false);
		expect(r.lines.join("\n")).toContain(JSON.stringify(data, null, 2));
		expect(r.lines.join("\n")).toContain(
			JSON.stringify(Object.fromEntries(nums)),
		);
		expect(r.lines.join("\n")).not.toContain(CUT_MARK);
	});

	test("data at its schemas' largest is cut to fit; every listed number and every news ref stays", () => {
		const data = bigData();
		const nums = numbers(30);
		expect(JSON.stringify(data, null, 2).length).toBeGreaterThan(50_000);
		const budget = 19_000;
		const r = fitInputs(data, nums, budget);
		expect(r.trimmed).toBe(true);
		expect(size(r.lines)).toBeLessThanOrEqual(budget);
		const out = r.lines.join("\n");
		for (const [, ns] of nums)
			for (const n of ns) expect(out).toContain(JSON.stringify(n));
		expect(out).not.toContain("个数字没有列出");
		for (const it of data.news.items) expect(out).toContain(it.ref);
		expect(out).toContain(CUT_MARK);
		expect(out).toContain("被截掉的部分不要猜，也不要引用");
		// the data block is still JSON (cut texts and lists marked inside it)
		const block = r.lines[r.lines.indexOf("```json") + 1] as string;
		const parsed = JSON.parse(block);
		expect(Object.keys(parsed)).toEqual(["macro", "stock", "news"]);
	});

	test("too many numbers: each step's in turn up to the room left, the rest counted", () => {
		const nums = numbers(400);
		const budget = 19_000;
		const r = fitInputs(bigData(), nums, budget);
		expect(size(r.lines)).toBeLessThanOrEqual(budget);
		const out = r.lines.join("\n");
		const fence = r.lines.lastIndexOf("```json");
		const shown = JSON.parse(r.lines[fence + 1] as string) as Record<
			string,
			NumberUse[]
		>;
		const counts = Object.values(shown).map((ns) => ns.length);
		expect(Object.keys(shown)).toEqual(["macro", "stock", "news"]);
		expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
		const n = counts.reduce((a, b) => a + b, 0);
		expect(n).toBeGreaterThan(0);
		expect(out).toContain(`另有 ${1200 - n} 个数字没有列出`);
		// some data is still given
		expect(out).toContain("前面步骤的结果（只有它们的结构化结果）");
	});

	test("ref and symbol fields are never cut, even at the tightest limits", () => {
		const longRef = `news:sec_edgar:${"r".repeat(400)}`;
		const data = {
			news: {
				summary: text(2000),
				items: [
					{ title: text(300), ref: longRef, symbols: ["NVDA"], point: "" },
				],
			},
		};
		const r = fitInputs(data, [], 1200);
		expect(size(r.lines)).toBeLessThanOrEqual(1200);
		expect(r.lines.join("\n")).toContain(longRef);
	});

	test("when not even the cut data fits, it is left out with a note", () => {
		const r = fitInputs(bigData(), [], 300);
		expect(r.trimmed).toBe(true);
		expect(r.lines.join("\n")).toContain("结构化结果太长，没有列出");
		expect(size(r.lines)).toBeLessThanOrEqual(300);
	});
});
