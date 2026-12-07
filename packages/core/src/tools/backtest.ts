import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type BacktestMetrics,
	type BacktestResult,
	DEFAULT_ROWS_LIMIT,
	DEFAULT_TRADES_LIMIT,
	type EQUITY_STEPS,
	type EquityView,
	MAX_EQUITY_POINTS,
	makeRef,
	type Num,
	type RowsView,
	RUN_ID_RE,
	type RunArgs,
	type SweepArgs,
	type SweepResult,
	type TradesView,
	type UtcString,
	zBacktestResult,
	zBacktestRule,
	zSweepResult,
} from "@houseview/protocol";
import { z } from "zod";
import { atomicCreateText } from "../store/files.js";
import { isoUtc } from "../time.js";
import { type HandlerTable, type ToolContext, ToolFailed } from "./context.js";

const BAD_OUTPUT = "DataEngine 返回格式不对";

const zRunRecord = z.object({
	kind: z.literal("backtest_run"),
	rule: zBacktestRule,
	asOf: z.string(),
	result: zBacktestResult,
});
type RunRecord = z.infer<typeof zRunRecord>;

const zSweepRecord = z.object({
	kind: z.literal("backtest_sweep"),
	rule: zBacktestRule,
	grid: z.record(z.string(), z.array(z.number())),
	split: z.object({ train_end: z.string() }),
	asOf: z.string(),
	result: zSweepResult,
});
type SweepRecord = z.infer<typeof zSweepRecord>;

/** <home>/runs/backtests/<runId>.json; the run id is checked so it can never escape the directory. */
export function runRecordPath(home: string, runId: string): string {
	if (!RUN_ID_RE.test(runId)) throw new Error("invalid run id");
	return join(home, "runs", "backtests", `${runId}.json`);
}

/** JSON with object keys sorted recursively and no whitespace. */
export function canonicalJson(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
	if (v !== null && typeof v === "object") {
		const o = v as Record<string, unknown>;
		const keys = Object.keys(o)
			.filter((k) => o[k] !== undefined)
			.sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
	}
	return JSON.stringify(v);
}

/** First 16 hex digits of sha256 of the canonical JSON of the run's identity. */
export function runIdOf(identity: unknown): string {
	return createHash("sha256")
		.update(canonicalJson(identity))
		.digest("hex")
		.slice(0, 16);
}

const MISSING = Symbol("missing");

/** RFC 6901 lookup; own properties and in-range array indexes only. */
export function getPointer(doc: unknown, pointer: string): unknown {
	if (pointer === "") return doc;
	if (!pointer.startsWith("/")) return MISSING;
	let cur = doc;
	for (const raw of pointer.slice(1).split("/")) {
		if (/~(?![01])/.test(raw)) return MISSING; // malformed escape
		const tok = raw.replace(/~1/g, "/").replace(/~0/g, "~");
		if (Array.isArray(cur)) {
			if (!/^(0|[1-9]\d*)$/.test(tok)) return MISSING;
			const i = Number(tok);
			if (i >= cur.length) return MISSING;
			cur = cur[i];
		} else if (cur !== null && typeof cur === "object") {
			if (!Object.hasOwn(cur, tok)) return MISSING;
			cur = (cur as Record<string, unknown>)[tok];
		} else return MISSING;
	}
	return cur;
}

/**
 * The scalar at `pointer` in a run record, or undefined when the record or the
 * path does not exist (or names an object, array or boolean).
 */
export function readRunValue(
	home: string,
	runId: string,
	pointer: string,
): string | number | null | undefined {
	let doc: unknown;
	try {
		doc = JSON.parse(readFileSync(runRecordPath(home, runId), "utf8"));
	} catch {
		return undefined;
	}
	const v = getPointer(doc, pointer);
	return v === null || typeof v === "number" || typeof v === "string"
		? v
		: undefined;
}

/** RFC 6901 reference token: "~" → "~0", "/" → "~1". */
export const escapeToken = (k: string): string =>
	k.replace(/~/g, "~0").replace(/\//g, "~1");

/** A record's identity: everything but the result. The run id is its hash. */
function identityOf<R extends { result: unknown }>(rec: R): Omit<R, "result"> {
	const { result: _, ...id } = rec;
	return id;
}

/** Parse a stored record and check it belongs to this request. */
function checkStored<T extends { result: unknown }>(
	stored: unknown,
	runId: string,
	identity: Omit<T, "result">,
	schema: z.ZodType<T>,
): T {
	const parsed = schema.safeParse(stored);
	if (!parsed.success) throw new ToolFailed(`运行记录 ${runId} 格式不对`);
	if (canonicalJson(identityOf(parsed.data)) !== canonicalJson(identity))
		throw new ToolFailed("运行记录冲突");
	return parsed.data;
}

function readStored(path: string, runId: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new ToolFailed(`运行记录 ${runId} 无法读取`);
	}
}

/**
 * The run record for `identity`: an existing one is reused without calling the
 * engine; otherwise `compute` runs and its record is written once. A record is
 * never rewritten, so refs handed out earlier keep resolving to the values they
 * were issued with. Returns what the file holds.
 */
async function runOnce<T extends { result: unknown }>(
	home: string,
	identity: Omit<T, "result">,
	schema: z.ZodType<T>,
	compute: () => Promise<T["result"]>,
): Promise<{ runId: string; rec: T }> {
	const runId = runIdOf(identity);
	const path = runRecordPath(home, runId);
	if (existsSync(path)) {
		const rec = checkStored(readStored(path, runId), runId, identity, schema);
		return { runId, rec };
	}
	const result = await compute();
	const text = `${JSON.stringify({ ...identity, result })}\n`;
	// Read back from the text written, so values match the file exactly (e.g. -0 → 0).
	// If another call won the race, its record is the source of truth.
	const stored = atomicCreateText(path, text)
		? JSON.parse(text)
		: readStored(path, runId);
	return { runId, rec: checkStored(stored, runId, identity, schema) };
}

function numsFor(runId: string) {
	const num = (pointer: string, value: number | null): Num => ({
		value,
		ref: makeRef({ kind: "bt", runId, pointer }),
	});
	const metrics = (m: BacktestMetrics, base: string) =>
		Object.fromEntries(
			Object.entries(m).map(([k, v]) => [
				k,
				num(`${base}/${escapeToken(k)}`, v),
			]),
		) as Record<keyof BacktestMetrics, Num>;
	return { num, metrics };
}

function asOfNow(ctx: ToolContext): UtcString {
	return isoUtc(ctx.clock());
}

type EquityStep = (typeof EQUITY_STEPS)[number];

const periodKey: Record<EquityStep, (d: string) => string> = {
	year: (d) => d.slice(0, 4),
	quarter: (d) => `${d.slice(0, 4)}Q${Math.ceil(Number(d.slice(5, 7)) / 3)}`,
	month: (d) => d.slice(0, 7),
};

/** Indexes of the last point of each calendar year/quarter/month (the final point is always one). */
export function periodEnds(dates: string[], every: EquityStep): number[] {
	const key = periodKey[every];
	const out: number[] = [];
	dates.forEach((d, i) => {
		const next = dates[i + 1];
		if (next === undefined || key(next) !== key(d)) out.push(i);
	});
	return out;
}

/** Trade indexes in the requested order; trades without a return sort last for best/worst. */
export function tradeOrder(
	trades: readonly { return: number | null }[],
	order: TradesView["order"],
): number[] {
	const idx = trades.map((_, i) => i);
	if (order === "earliest") return idx;
	if (order === "latest") return idx.reverse();
	const sign = order === "best" ? -1 : 1;
	return idx.sort((a, b) => {
		const ra = (trades[a] as { return: number | null }).return;
		const rb = (trades[b] as { return: number | null }).return;
		if (ra === null || rb === null)
			return ra === rb ? a - b : ra === null ? 1 : -1;
		return sign * (ra - rb) || a - b;
	});
}

type Nums = ReturnType<typeof numsFor>;

function tradesView(r: BacktestResult, { num }: Nums, v: TradesView) {
	const order = tradeOrder(r.trades, v.order);
	const picked = order.slice(v.offset, v.offset + v.limit);
	return {
		trades_order: v.order,
		// refs keep each trade's index in the record
		trades: picked.map((i) => {
			const t = r.trades[i] as BacktestResult["trades"][number];
			const p = `/result/trades/${i}`;
			return {
				entry_date: t.entry_date,
				entry_price: num(`${p}/entry_price`, t.entry_price),
				exit_date: t.exit_date,
				exit_price: num(`${p}/exit_price`, t.exit_price),
				pnl: num(`${p}/pnl`, t.pnl),
				return: num(`${p}/return`, t.return),
				open: t.open,
			};
		}),
		trades_more: v.offset + v.limit < order.length,
	};
}

function equityView(r: BacktestResult, { num }: Nums, v: EquityView) {
	const inRange = r.equity
		.map((e, i) => ({ date: e.date, i }))
		.filter(
			({ date }) =>
				(v.from === undefined || date >= v.from) &&
				(v.to === undefined || date <= v.to),
		);
	const ends = periodEnds(
		inRange.map((x) => x.date),
		v.every,
	).map((k) => (inRange[k] as { i: number }).i);
	const kept = ends.slice(-MAX_EQUITY_POINTS);
	const bench = new Map(r.benchmark_equity.map((e, i) => [e.date, i]));
	return {
		equity_every: v.every,
		equity: kept.map((i) => {
			const e = r.equity[i] as BacktestResult["equity"][number];
			const b = bench.get(e.date);
			return {
				date: e.date,
				strategy: num(`/result/equity/${i}/value`, e.value),
				buy_and_hold:
					b === undefined
						? null
						: num(
								`/result/benchmark_equity/${b}/value`,
								(r.benchmark_equity[b] as { value: number | null }).value,
							),
			};
		}),
		equity_truncated: kept.length < ends.length,
	};
}

export async function backtestRun(ctx: ToolContext, a: RunArgs) {
	const asOf = asOfNow(ctx);
	// omitted params and {} are the same run
	const rule = { ...a.rule, params: a.rule.params ?? {} };
	// the views only pick what to show: they are not part of the run's identity
	const identity = { kind: "backtest_run" as const, rule, asOf };
	const { runId, rec } = await runOnce<RunRecord>(
		ctx.home,
		identity,
		zRunRecord,
		async () => {
			const raw = await ctx.dataengine.call("backtest_run", {
				rule,
				as_of: asOf,
			});
			const parsed = zBacktestResult.safeParse(raw);
			if (!parsed.success) throw new ToolFailed(BAD_OUTPUT);
			return parsed.data;
		},
	);
	const r = rec.result;
	const nums = numsFor(runId);
	const { num, metrics } = nums;
	return {
		runId,
		asOf: rec.asOf,
		asset: r.asset,
		kind: r.kind,
		period: r.period,
		days: num("/result/days", r.days),
		warmup_end: r.warmup_end,
		metrics: metrics(r.metrics, "/result/metrics"),
		benchmark: metrics(r.benchmark, "/result/benchmark"),
		...tradesView(
			r,
			nums,
			a.trades ?? {
				order: "latest",
				offset: 0,
				limit: DEFAULT_TRADES_LIMIT,
			},
		),
		...equityView(r, nums, a.equity ?? { every: "year" }),
		warnings: r.warnings,
		data: r.data,
	};
}

function sweepRows(r: SweepResult, { num, metrics }: Nums, v: RowsView) {
	const params = (i: number, p: Record<string, number>) =>
		Object.fromEntries(
			Object.entries(p).map(([k, x]) => [
				k,
				num(`/result/rows/${i}/params/${escapeToken(k)}`, x),
			]),
		);
	const full = (i: number) => {
		const row = r.rows[i] as SweepResult["rows"][number];
		return {
			params: params(i, row.params),
			train: metrics(row.train, `/result/rows/${i}/train`),
			test: metrics(row.test, `/result/rows/${i}/test`),
		};
	};
	const brief = (i: number) => {
		const row = r.rows[i] as SweepResult["rows"][number];
		const p = `/result/rows/${i}`;
		return {
			params: params(i, row.params),
			train: { sharpe: num(`${p}/train/sharpe`, row.train.sharpe) },
			test: {
				sharpe: num(`${p}/test/sharpe`, row.test.sharpe),
				trades: num(`${p}/test/trades`, row.test.trades),
			},
		};
	};
	const shown = r.rows.map((_, i) => i).slice(v.offset, v.offset + v.limit);
	return {
		best_row: r.rows[r.best] === undefined ? null : full(r.best),
		rows: shown.map(v.full ? full : brief),
		rows_more: v.offset + v.limit < r.rows.length,
	};
}

export async function backtestSweep(ctx: ToolContext, a: SweepArgs) {
	const asOf = asOfNow(ctx);
	const { grid, split } = a;
	const rule = { ...a.rule, params: a.rule.params ?? {} };
	const identity = {
		kind: "backtest_sweep" as const,
		rule,
		grid,
		split,
		asOf,
	};
	const { runId, rec } = await runOnce<SweepRecord>(
		ctx.home,
		identity,
		zSweepRecord,
		async () => {
			const raw = await ctx.dataengine.call("backtest_sweep", {
				rule,
				grid,
				split,
				as_of: asOf,
			});
			const parsed = zSweepResult.safeParse(raw);
			if (!parsed.success) throw new ToolFailed(BAD_OUTPUT);
			return parsed.data;
		},
	);
	const r = rec.result;
	const nums = numsFor(runId);
	const { num } = nums;
	return {
		runId,
		asOf: rec.asOf,
		best: num("/result/best", r.best),
		...sweepRows(
			r,
			nums,
			a.rows ?? { offset: 0, limit: DEFAULT_ROWS_LIMIT, full: false },
		),
		sensitivity: {
			test_sharpe_same_sign_fraction: num(
				"/result/sensitivity/test_sharpe_same_sign_fraction",
				r.sensitivity.test_sharpe_same_sign_fraction,
			),
		},
		warnings: r.warnings,
	};
}

export const BACKTEST_HANDLERS: HandlerTable = {
	backtest_run: backtestRun,
	backtest_sweep: backtestSweep,
};
