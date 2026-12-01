import { describe, expect, it } from "vitest";
import {
	zBacktestResult,
	zBacktestRule,
	zSignalsEvalResult,
	zSweepArgs,
	zSweepResult,
} from "../src/index.js";

const rule = {
	asset: "NVDA",
	signal: 'close("NVDA") > sma(close("NVDA"), {n})',
	entry: "signal_true",
	exit: "signal_false",
	execution: "next_open",
	period: { start: "2018-01-01", end: "2026-11-28" },
	benchmark: "buy_and_hold",
	params: { n: 120 },
};

describe("zBacktestRule", () => {
	it("accepts a rule and defaults costs per key", () => {
		const r = zBacktestRule.parse(rule);
		expect(r.costs).toEqual({ fee_bps: 1, slippage_bps: 5 });
		expect(
			zBacktestRule.parse({ ...rule, costs: { fee_bps: 3 } }).costs,
		).toEqual({ fee_bps: 3, slippage_bps: 5 });
	});
	it("defaults the optional fixed fields", () => {
		const min = {
			asset: rule.asset,
			signal: rule.signal,
			period: rule.period,
		};
		const r = zBacktestRule.parse(min);
		expect(r.entry).toBe("signal_true");
		expect(r.benchmark).toBe("buy_and_hold");
	});
	it.each([
		["unknown key", { ...rule, extra: 1 }],
		["empty asset", { ...rule, asset: "" }],
		["long asset", { ...rule, asset: "A".repeat(33) }],
		["long signal", { ...rule, signal: "1".repeat(501) }],
		["bad entry", { ...rule, entry: "x" }],
		["fee > 100", { ...rule, costs: { fee_bps: 101 } }],
		["fee < 0", { ...rule, costs: { slippage_bps: -1 } }],
		[
			"start == end",
			{ ...rule, period: { start: "2020-01-01", end: "2020-01-01" } },
		],
		[
			"start > end",
			{ ...rule, period: { start: "2021-01-01", end: "2020-01-01" } },
		],
		["bad date", { ...rule, period: { start: "2020-1-1", end: "2021-01-01" } }],
		["non-finite param", { ...rule, params: { n: Number.POSITIVE_INFINITY } }],
		["string param", { ...rule, params: { n: "1" } }],
		["unknown cost key", { ...rule, costs: { fee: 1 } }],
	])("rejects %s", (_n, v) => {
		expect(zBacktestRule.safeParse(v).success).toBe(false);
	});
});

describe("zSweepArgs", () => {
	const args = {
		rule,
		grid: { n: [50, 100, 200] },
		split: { train_end: "2022-12-31" },
	};
	it("accepts", () => {
		expect(zSweepArgs.safeParse(args).success).toBe(true);
	});
	it("rejects empty grid values, bad split, > 200 combos", () => {
		expect(zSweepArgs.safeParse({ ...args, grid: { n: [] } }).success).toBe(
			false,
		);
		expect(
			zSweepArgs.safeParse({ ...args, split: { train_end: "x" } }).success,
		).toBe(false);
		const a = Array.from({ length: 15 }, (_, i) => i);
		expect(zSweepArgs.safeParse({ ...args, grid: { a, b: a } }).success).toBe(
			false,
		);
		const c = Array.from({ length: 14 }, (_, i) => i);
		expect(
			zSweepArgs.safeParse({ ...args, grid: { a: c, b: c } }).success,
		).toBe(true);
	});
});

const metrics = {
	total_return: 0.1,
	cagr: null,
	max_drawdown: -0.2,
	sharpe: 1.1,
	win_rate: null,
	trades: 3,
	exposure: 0.5,
};

describe("results", () => {
	it("parses a backtest result with nulls", () => {
		const res = {
			asset: "NVDA",
			kind: "stock",
			period: { start: "2020-01-01", end: "2021-01-01" },
			days: 252,
			warmup_end: null,
			metrics,
			benchmark: metrics,
			trades: [
				{
					entry_date: "2020-02-03",
					entry_price: 10,
					exit_date: null,
					exit_price: null,
					shares: 1.5,
					pnl: 2,
					return: 0.1,
					open: true,
				},
			],
			equity: [{ date: "2020-01-02", value: 10000 }],
			benchmark_equity: [],
			warnings: ["w"],
			data: [
				{
					id: "yahoo:NVDA:close",
					source: "yahoo",
					first_obs: "2020-01-02",
					last_obs: null,
					release_lag: null,
					revised: false,
					connector_hash: null,
				},
			],
		};
		expect(zBacktestResult.safeParse(res).success).toBe(true);
		expect(zBacktestResult.safeParse({ ...res, days: 1.5 }).success).toBe(
			false,
		);
	});
	it("parses sweep and signals results", () => {
		expect(
			zSweepResult.safeParse({
				rows: [{ params: { n: 5 }, train: metrics, test: metrics }],
				best: 0,
				sensitivity: { test_sharpe_same_sign_fraction: null },
				warnings: [],
			}).success,
		).toBe(true);
		expect(
			zSignalsEvalResult.safeParse({
				date: "2020-01-02",
				value: true,
				previous: null,
				parts: { a: 1, b: null },
			}).success,
		).toBe(true);
	});
});
