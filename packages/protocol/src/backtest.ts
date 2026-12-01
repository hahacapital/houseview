import { z } from "zod";
import { zIsoDate } from "./decimal.js";

/** Mirrors dataengine/src/houseview_dataengine/backtest.py validation. */
const zBps = z.number().min(0).max(100);

export const zBacktestRule = z.strictObject({
	asset: z.string().min(1).max(32),
	signal: z.string().min(1).max(500),
	entry: z.literal("signal_true").default("signal_true"),
	exit: z.literal("signal_false").default("signal_false"),
	execution: z.literal("next_open").default("next_open"),
	costs: z
		.strictObject({
			fee_bps: zBps.default(1),
			slippage_bps: zBps.default(5),
		})
		.default({ fee_bps: 1, slippage_bps: 5 }),
	period: z
		.strictObject({ start: zIsoDate, end: zIsoDate })
		.refine((p) => p.start < p.end, "period.start must be before period.end"),
	benchmark: z.literal("buy_and_hold").default("buy_and_hold"),
	params: z.record(z.string(), z.number().finite()).optional(),
});
export type BacktestRule = z.infer<typeof zBacktestRule>;

export const MAX_GRID_COMBINATIONS = 200;

export const zSweepArgs = z.strictObject({
	rule: zBacktestRule,
	grid: z
		.record(z.string(), z.array(z.number().finite()).nonempty())
		.refine((g) => Object.keys(g).length > 0, "grid must have a parameter")
		.refine(
			(g) =>
				Object.values(g).reduce((n, v) => n * v.length, 1) <=
				MAX_GRID_COMBINATIONS,
			`grid has more than ${MAX_GRID_COMBINATIONS} combinations`,
		),
	split: z.strictObject({ train_end: zIsoDate }),
});
export type SweepArgs = z.infer<typeof zSweepArgs>;

const zNum = z.number().nullable();

export const zBacktestMetrics = z.object({
	total_return: zNum,
	cagr: zNum,
	max_drawdown: zNum,
	sharpe: zNum,
	win_rate: zNum,
	trades: z.number().int(),
	exposure: zNum,
});
export type BacktestMetrics = z.infer<typeof zBacktestMetrics>;

export const zBacktestTrade = z.object({
	entry_date: zIsoDate,
	entry_price: zNum,
	exit_date: zIsoDate.nullable(),
	exit_price: zNum,
	shares: zNum,
	pnl: zNum,
	return: zNum,
	open: z.boolean(),
});

const zCurve = z.array(z.object({ date: zIsoDate, value: zNum }));

export const zBacktestData = z.object({
	id: z.string(),
	source: z.string().nullable(),
	first_obs: zIsoDate.nullable(),
	last_obs: zIsoDate.nullable(),
	release_lag: z.string().nullable(),
	revised: z.boolean(),
	connector_hash: z.string().nullable(),
});

export const zBacktestResult = z.object({
	asset: z.string(),
	kind: z.string(),
	period: z.object({ start: zIsoDate, end: zIsoDate }),
	days: z.number().int(),
	warmup_end: zIsoDate.nullable(),
	metrics: zBacktestMetrics,
	benchmark: zBacktestMetrics,
	trades: z.array(zBacktestTrade),
	equity: zCurve,
	benchmark_equity: zCurve,
	warnings: z.array(z.string()),
	data: z.array(zBacktestData),
});
export type BacktestResult = z.infer<typeof zBacktestResult>;

export const zSweepResult = z.object({
	rows: z.array(
		z.object({
			params: z.record(z.string(), z.number()),
			train: zBacktestMetrics,
			test: zBacktestMetrics,
		}),
	),
	best: z.number().int(),
	sensitivity: z.object({ test_sharpe_same_sign_fraction: zNum }),
	warnings: z.array(z.string()),
});
export type SweepResult = z.infer<typeof zSweepResult>;

const zPart = z.union([z.number(), z.boolean()]).nullable();

export const zSignalsEvalResult = z.object({
	date: zIsoDate,
	value: z.boolean().nullable(),
	previous: z
		.object({ date: zIsoDate, value: z.boolean().nullable() })
		.nullable(),
	parts: z.record(z.string(), zPart),
});
export type SignalsEvalResult = z.infer<typeof zSignalsEvalResult>;
