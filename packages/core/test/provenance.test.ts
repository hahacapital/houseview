import type { Claim, NumberUse, Observation } from "@houseview/protocol";
import { makeRef, parseRef } from "@houseview/protocol";
import { beforeAll, describe, expect, test } from "vitest";
import { checkClaims, numbersInText } from "../src/provenance/check.js";
import { evalFormula, FormulaError } from "../src/provenance/formula.js";
import { EventStore } from "../src/store/events.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { atEt } from "../src/time.js";
import type { ToolContext } from "../src/tools/context.js";
import { portfolioChanges, portfolioGet } from "../src/tools/portfolio.js";
import { buildLedgerHome } from "./support/ledger-home.js";

const NOW = atEt("2026-07-20", "12:00");
const SEEN = "2026-07-20T00:00:00Z";
let ctx: ToolContext;

const ob = (seriesId: string, value: number): Observation => ({
	seriesId,
	obsDate: "2026-07-15",
	availableAt: "2026-07-16T00:00:00Z",
	value,
	vintage: "",
	fetchedAt: "2026-07-16T00:00:00Z",
});
const s = (seriesId: string) =>
	makeRef({
		kind: "series",
		seriesId,
		obsDate: "2026-07-15",
		vintage: "",
		asOf: SEEN,
	});
const NEWS = "news:yahoo%3Aabc";

beforeAll(async () => {
	const { ledger } = await buildLedgerHome([["2026-07-13", "2026-07-17"]]);
	const series = new SqliteSeriesStore(":memory:");
	const events = new EventStore(":memory:");
	const values: Record<string, number> = {
		W: 0.042,
		W2: 0.04204,
		W3: 0.04206,
		NEG: -0.042,
		PCT: 4.2,
		A: 105,
		B: 100,
		BIG: 1234.5,
	};
	for (const id of Object.keys(values))
		series.upsertSeries({
			id,
			name: id,
			source: "t",
			unit: "u",
			freq: "D",
			connectorHash: "",
			license: "",
		});
	series.addObservations(Object.entries(values).map(([id, v]) => ob(id, v)));
	events.addNews([
		{
			id: "yahoo:abc",
			source: "yahoo",
			title: "JPM 二季度营收超预期",
			summary: "营收同比增长 12.5%，达到 1,234.5 亿美元。",
			url: "https://example.com/a",
			publishedAt: "2026-07-15T12:00:00Z",
			availableAt: "2026-07-15T12:00:00Z",
			fetchedAt: "2026-07-15T13:00:00Z",
			symbols: ["JPM"],
		},
	]);
	ctx = {
		ledger,
		series,
		events,
		clock: () => NOW,
		dataengine: undefined as never,
		home: "",
	};
}, 120_000);

const one = (n: NumberUse, text = "数字见下") =>
	checkClaims(ctx, [{ text, numbers: [n] }]);
const status = (n: NumberUse, text?: string) =>
	one(n, text).results.map((r) => r.status);

describe("ref values within the written precision", () => {
	test("4.2 with unit pct matches 0.042; 4.3 does not", () => {
		const ok = one({ value: "4.2", ref: s("W"), unit: "pct" });
		expect(ok.ok).toBe(true);
		expect(ok.results).toEqual([
			{ claimIndex: 0, numberIndex: 0, status: "ok" },
		]);
		const bad = one({ value: "4.3", ref: s("W"), unit: "pct" });
		expect(bad.ok).toBe(false);
		expect(bad.results[0]).toMatchObject({
			status: "mismatch",
			expected: "4.2",
			got: "4.3",
		});
	});

	test("4.20 is checked to 0.005, 4.2 to 0.05", () => {
		expect(status({ value: "4.20", ref: s("W2"), unit: "pct" })).toEqual([
			"ok",
		]);
		expect(status({ value: "4.20", ref: s("W3"), unit: "pct" })).toEqual([
			"mismatch",
		]);
		expect(status({ value: "4.2", ref: s("W3"), unit: "pct" })).toEqual(["ok"]);
	});

	test("unit abs, or a value already in percent, is not scaled", () => {
		expect(status({ value: "4.2", ref: s("W"), unit: "abs" })).toEqual([
			"mismatch",
		]);
		expect(status({ value: "4.2", ref: s("PCT") })).toEqual(["ok"]);
		expect(status({ value: "4.2", ref: s("PCT"), unit: "pct" })).toEqual([
			"mismatch",
		]);
	});

	test("a value written with % and no unit may match either way", () => {
		expect(status({ value: "4.2%", ref: s("W") })).toEqual(["ok"]);
		expect(status({ value: "4.2%", ref: s("PCT") })).toEqual(["ok"]);
	});

	test("thousands separators and scale suffixes", () => {
		expect(status({ value: "1,234.50", ref: s("BIG") })).toEqual(["ok"]);
		expect(status({ value: "1.2345k", ref: s("BIG") })).toEqual(["ok"]);
		expect(status({ value: "1,235", ref: s("BIG") })).toEqual(["ok"]);
		expect(status({ value: "1,236", ref: s("BIG") })).toEqual(["mismatch"]);
	});

	test("an unsigned value matches the magnitude; an explicit sign must agree", () => {
		expect(status({ value: "4.2", ref: s("NEG"), unit: "pct" })).toEqual([
			"ok",
		]);
		expect(status({ value: "-4.2", ref: s("NEG"), unit: "pct" })).toEqual([
			"ok",
		]);
		expect(status({ value: "-4.2", ref: s("W"), unit: "pct" })).toEqual([
			"mismatch",
		]);
		expect(status({ value: "+4.2", ref: s("NEG"), unit: "pct" })).toEqual([
			"mismatch",
		]);
	});

	test("a value that is not a number is a mismatch", () => {
		expect(status({ value: "约四成", ref: s("W") })).toEqual(["mismatch"]);
	});

	test("an unknown or malformed ref is ref_not_found", () => {
		expect(status({ value: "1", ref: s("NOPE") })).toEqual(["ref_not_found"]);
		expect(status({ value: "1", ref: "foo:bar" })).toEqual(["ref_not_found"]);
	});

	test("no ref and no formula is missing_ref", () => {
		expect(status({ value: "42" })).toEqual(["missing_ref"]);
	});
});

describe("formulas", () => {
	test("$1 / $2 - 1 is recomputed from the two refs", () => {
		expect(
			status({
				value: "5.0",
				formula: "$1 / $2 - 1",
				inputs: [s("A"), s("B")],
				unit: "pct",
			}),
		).toEqual(["ok"]);
		const bad = one({
			value: "6",
			formula: "$1 / $2 - 1",
			inputs: [s("A"), s("B")],
			unit: "pct",
		});
		expect(bad.results[0]).toMatchObject({ status: "mismatch", expected: "5" });
	});

	test("a formula is checked instead of a ref given alongside it", () => {
		expect(
			status({
				value: "205",
				ref: s("A"),
				formula: "$1 + $2",
				inputs: [s("A"), s("B")],
			}),
		).toEqual(["ok"]);
	});

	test("anything but numbers, + - * /, parentheses and $n is bad_formula", () => {
		for (const formula of [
			"$1 + alert(1)",
			"$1 ** 2",
			"$1 +",
			"($1",
			"$1 $2",
			"Math.PI",
			"$0",
		])
			expect(
				status({ value: "1", formula, inputs: [s("A"), s("B")] }),
				formula,
			).toEqual(["bad_formula"]);
	});

	test("division by zero and an input past the list are bad_formula", () => {
		expect(
			status({
				value: "1",
				formula: "$1 / ($2 - $2)",
				inputs: [s("A"), s("B")],
			}),
		).toEqual(["bad_formula"]);
		expect(
			status({ value: "1", formula: "$3", inputs: [s("A"), s("B")] }),
		).toEqual(["bad_formula"]);
	});

	test("a formula that uses no ref is a number from nowhere", () => {
		expect(status({ value: "42", formula: "21 * 2" })).toEqual(["missing_ref"]);
	});

	test("an input ref that does not resolve is ref_not_found; a news input is bad_formula", () => {
		expect(
			status({ value: "1", formula: "$1 * 2", inputs: [s("NOPE")] }),
		).toEqual(["ref_not_found"]);
		expect(status({ value: "1", formula: "$1 * 2", inputs: [NEWS] })).toEqual([
			"bad_formula",
		]);
	});

	test("evalFormula: precedence, unary minus, constants; no eval", () => {
		const v = (f: string, xs: string[] = []) => evalFormula(f, xs).toString();
		expect(v("1 + 2 * 3")).toBe("7");
		expect(v("(1 + 2) * 3")).toBe("9");
		expect(v("-$1 + 10", ["4"])).toBe("6");
		expect(v("$1 / $2 - 1", ["105", "100"])).toBe("0.05");
		expect(v("0.1 + 0.2")).toBe("0.3");
		expect(() => v("1 / 0")).toThrow(FormulaError);
		expect(() => v("constructor")).toThrow(FormulaError);
	});
});

describe("news numbers", () => {
	test("a number in the summary or title passes", () => {
		expect(status({ value: "12.5%", ref: NEWS })).toEqual(["ok"]);
		expect(status({ value: "12.5", ref: NEWS, unit: "pct" })).toEqual(["ok"]);
		expect(status({ value: "1234.5", ref: NEWS })).toEqual(["ok"]);
		expect(status({ value: "1,234.5", ref: NEWS })).toEqual(["ok"]);
	});

	test("a number not in the item is news_text_missing, a part of one too", () => {
		expect(status({ value: "13", ref: NEWS })).toEqual(["news_text_missing"]);
		expect(status({ value: "2.5", ref: NEWS })).toEqual(["news_text_missing"]);
		expect(status({ value: "234.5", ref: NEWS })).toEqual([
			"news_text_missing",
		]);
	});

	test("a news item that does not exist is ref_not_found", () => {
		expect(status({ value: "12.5", ref: "news:yahoo%3Anope" })).toEqual([
			"ref_not_found",
		]);
	});
});

describe("numbers in the text", () => {
	test("a number in the text but not listed is missing_ref", () => {
		const r = checkClaims(ctx, [{ text: "JPM 今天下跌 5.3%。", numbers: [] }]);
		expect(r.ok).toBe(false);
		expect(r.results).toEqual([
			expect.objectContaining({
				claimIndex: 0,
				numberIndex: null,
				status: "missing_ref",
				got: "5.3%",
			}),
		]);
	});

	test("years, dates and small ordinals are not numbers to cite", () => {
		const r = checkClaims(ctx, [
			{ text: "2026 年 7 月 15 日，第 3 条，2026-07-15 收盘后。", numbers: [] },
		]);
		expect(r).toEqual({ ok: true, results: [] });
		expect(numbersInText("2026 年")).toEqual([]);
	});

	test("a listed number covers its mentions, written with or without sign", () => {
		const claims: Claim[] = [
			{
				text: "利润率下跌 4.2%，仍是 4.2% 左右。",
				numbers: [{ value: "-4.2", ref: s("NEG"), unit: "pct" }],
			},
		];
		expect(checkClaims(ctx, claims)).toEqual({
			ok: true,
			results: [{ claimIndex: 0, numberIndex: 0, status: "ok" }],
		});
	});

	test("claim and number indexes point at the failing number", () => {
		const r = checkClaims(ctx, [
			{ text: "第一条", numbers: [] },
			{
				text: "A 是 105，B 是 99",
				numbers: [
					{ value: "105", ref: s("A") },
					{ value: "99", ref: s("B") },
				],
			},
		]);
		expect(r.results).toEqual([
			{ claimIndex: 1, numberIndex: 0, status: "ok" },
			expect.objectContaining({
				claimIndex: 1,
				numberIndex: 1,
				status: "mismatch",
				expected: "100",
				got: "99",
			}),
		]);
	});
});

describe("refs that could drift", () => {
	const pf = () => portfolioGet(ctx, {});
	const jpm = () => {
		const h = pf().holdings.find((x) => x.symbol === "JPM");
		if (h === undefined) throw new Error("no JPM");
		return h;
	};

	test("versioned pos and pinned chg refs from the tools pass", () => {
		const u = jpm().byAccount[0]?.units;
		const c = portfolioChanges(ctx, {
			from: "2026-07-13",
			to: "2026-07-17",
		}).changes[0]?.valueDelta;
		if (u === undefined || c === undefined || c.value === null)
			throw new Error("fixture");
		expect(status({ value: u.value as string, ref: u.ref })).toEqual(["ok"]);
		expect(status({ value: c.value as string, ref: c.ref })).toEqual(["ok"]);
	});

	test("unversioned pos/cash and unpinned chg refs are flagged", () => {
		const u = jpm().byAccount[0]?.units;
		if (u === undefined) throw new Error("fixture");
		const p = parseRef(u.ref);
		if (p.kind !== "pos") throw new Error("fixture");
		const old = makeRef({ ...p, ver: null });
		expect(status({ value: u.value as string, ref: old })).toEqual([
			"unpinned_ref",
		]);
		const cash = makeRef({
			kind: "cash",
			accountId: p.accountId,
			stateDate: p.stateDate,
			ver: null,
		});
		expect(status({ value: "1", ref: cash })).toEqual(["unpinned_ref"]);
		const chg = makeRef({
			kind: "chg",
			from: "2026-07-13",
			fromAsOf: null,
			to: "2026-07-17",
			toAsOf: null,
			symbol: "JPM",
			field: "unitsDelta",
		});
		expect(status({ value: "0", ref: chg })).toEqual(["unpinned_ref"]);
		// also as a formula input
		expect(
			status({ value: u.value as string, formula: "$1", inputs: [old] }),
		).toEqual(["unpinned_ref"]);
	});

	test("a pf ref with a future asOf is rejected like a future chg instant", () => {
		const w = jpm().units;
		expect(status({ value: w.value as string, ref: w.ref })).toEqual(["ok"]);
		const p = parseRef(w.ref);
		if (p.kind !== "pf") throw new Error("fixture");
		const future = makeRef({ ...p, asOf: "2026-12-31T00:00:00Z" });
		expect(status({ value: w.value as string, ref: future })).toEqual([
			"ref_not_found",
		]);
		const chgFuture = makeRef({
			kind: "chg",
			from: "2026-07-13",
			fromAsOf: "2026-07-13T23:00:00Z",
			to: "2026-07-17",
			toAsOf: "2026-12-31T00:00:00Z",
			symbol: "JPM",
			field: "unitsDelta",
		});
		expect(status({ value: "0", ref: chgFuture })).toEqual(["ref_not_found"]);
	});
});
