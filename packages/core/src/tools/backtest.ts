import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type BacktestMetrics,
	type BacktestRule,
	makeRef,
	type Num,
	RUN_ID_RE,
	type SweepArgs,
	type UtcString,
	zBacktestResult,
	zBacktestRule,
	zSweepResult,
} from "@houseview/protocol";
import { z } from "zod";
import { atomicCreateText } from "../store/files.js";
import { isoUtc } from "../time.js";
import { type HandlerTable, type ToolContext, ToolFailed } from "./context.js";

/** backtest_run returns at most this many trades: the last ones, with trades_truncated set. */
export const MAX_TRADES = 200;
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

/** Indexes of the last point of each calendar month (the final point is always one). */
export function monthEnds(dates: string[]): number[] {
	const out: number[] = [];
	dates.forEach((d, i) => {
		const next = dates[i + 1];
		if (next === undefined || next.slice(0, 7) !== d.slice(0, 7)) out.push(i);
	});
	return out;
}

export async function backtestRun(ctx: ToolContext, a: { rule: BacktestRule }) {
	const asOf = asOfNow(ctx);
	// omitted params and {} are the same run
	const rule = { ...a.rule, params: a.rule.params ?? {} };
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
	const { num, metrics } = numsFor(runId);
	// Keep the most recent trades (the open one is last); refs keep the original indexes.
	const firstTrade = Math.max(0, r.trades.length - MAX_TRADES);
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
		trades: r.trades.slice(firstTrade).map((t, k) => {
			const p = `/result/trades/${firstTrade + k}`;
			return {
				entry_date: t.entry_date,
				entry_price: num(`${p}/entry_price`, t.entry_price),
				exit_date: t.exit_date,
				exit_price: num(`${p}/exit_price`, t.exit_price),
				shares: num(`${p}/shares`, t.shares),
				pnl: num(`${p}/pnl`, t.pnl),
				return: num(`${p}/return`, t.return),
				open: t.open,
			};
		}),
		trades_truncated: r.trades.length > MAX_TRADES,
		equity_monthly: monthEnds(r.equity.map((e) => e.date)).map((i) => ({
			date: (r.equity[i] as { date: string }).date,
			value: num(
				`/result/equity/${i}/value`,
				(r.equity[i] as { value: number | null }).value,
			),
		})),
		warnings: r.warnings,
		data: r.data,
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
	const { num, metrics } = numsFor(runId);
	return {
		runId,
		asOf: rec.asOf,
		best: num("/result/best", r.best),
		rows: r.rows.map((row, i) => ({
			params: Object.fromEntries(
				Object.entries(row.params).map(([k, v]) => [
					k,
					num(`/result/rows/${i}/params/${escapeToken(k)}`, v),
				]),
			),
			train: metrics(row.train, `/result/rows/${i}/train`),
			test: metrics(row.test, `/result/rows/${i}/test`),
		})),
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
