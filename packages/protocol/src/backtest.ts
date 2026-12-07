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

/**
 * Which slice of a backtest_run result to return. The run record always holds
 * everything; these only choose what the response shows, so the same run can be
 * read again in other slices (backlog #82: the full result of a long daily run
 * is tens of thousands of characters).
 */
export const TRADE_ORDERS = ["latest", "earliest", "best", "worst"] as const;
export const DEFAULT_TRADES_LIMIT = 5;
export const MAX_TRADES_LIMIT = 20;
export const zTradesView = z.strictObject({
	order: z.enum(TRADE_ORDERS).default("latest"),
	offset: z.number().int().min(0).default(0),
	limit: z
		.number()
		.int()
		.min(1)
		.max(MAX_TRADES_LIMIT)
		.default(DEFAULT_TRADES_LIMIT),
});
export type TradesView = z.infer<typeof zTradesView>;

export const EQUITY_STEPS = ["year", "quarter", "month"] as const;
export const MAX_EQUITY_POINTS = 60;
export const zEquityView = z
	.strictObject({
		every: z.enum(EQUITY_STEPS).default("year"),
		from: zIsoDate.optional(),
		to: zIsoDate.optional(),
	})
	.refine(
		(e) => e.from === undefined || e.to === undefined || e.from <= e.to,
		"equity.from must not be after equity.to",
	);
export type EquityView = z.infer<typeof zEquityView>;

export const zRunArgs = z.strictObject({
	rule: zBacktestRule,
	trades: zTradesView.optional(),
	equity: zEquityView.optional(),
});
export type RunArgs = z.infer<typeof zRunArgs>;

export const DEFAULT_ROWS_LIMIT = 10;
export const MAX_ROWS_LIMIT = 50;
/** With full metrics a row is ~1.5k characters, so fewer fit in one answer. */
export const MAX_FULL_ROWS_LIMIT = 10;
export const zRowsView = z
	.strictObject({
		offset: z.number().int().min(0).default(0),
		limit: z
			.number()
			.int()
			.min(1)
			.max(MAX_ROWS_LIMIT)
			.default(DEFAULT_ROWS_LIMIT),
		full: z.boolean().default(false),
	})
	.refine(
		(r) => !r.full || r.limit <= MAX_FULL_ROWS_LIMIT,
		`rows.limit must be at most ${MAX_FULL_ROWS_LIMIT} when rows.full is true`,
	);
export type RowsView = z.infer<typeof zRowsView>;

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
	rows: zRowsView.optional(),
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
