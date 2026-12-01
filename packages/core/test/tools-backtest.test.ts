import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Num } from "@houseview/protocol";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { DataEngine } from "../src/dataengine/supervisor.js";
import { ensureLayout } from "../src/paths.js";
import { findSql } from "../src/store/series.js";
import { escapeToken, getPointer, monthEnds } from "../src/tools/backtest.js";
import type { ToolContext } from "../src/tools/context.js";
import { RefNotFound, resolveRef } from "../src/tools/refs.js";
import { callTool, listTools, ToolError } from "../src/tools/registry.js";

const hasUv = spawnSync("uv", ["--version"]).status === 0;

// ---- the Task 6 golden case (dataengine/tests/test_backtest.py), re-created here ----
const DAYS = [
	"2026-01-05",
	"2026-01-06",
	"2026-01-07",
	"2026-01-08",
	"2026-01-09",
	"2026-01-12",
	"2026-01-13",
	"2026-01-14",
	"2026-01-15",
	"2026-01-16",
];
const OPENS = [100, 100, 102, 105, 104, 107, 110, 108, 106, 109];
const CLOSES = [100, 101, 104, 103, 106, 108, 109, 107, 105, 112];
const SIG = [0, 1, 1, 1, 1, 0, 0, 1, 1, 1];
const AS_OF = "2026-01-20T00:00:00Z";
const RULE = {
	asset: "TST",
	signal: 'series("test:sig") > 0.5',
	costs: { fee_bps: 10, slippage_bps: 10 },
	period: { start: "2026-01-05", end: "2026-01-16" },
};
const SAMPLE_1 = "样本太少：只有 1 笔交易，结论不可靠";

// Hand arithmetic, copied from test_backtest.py (fee 0.001, slippage 0.001).
const E1 = 102 * 1.001;
const SH1 = 10000 / (E1 * 1.001);
const X1 = 110 * 0.999;
const C2 = SH1 * X1 * (1 - 0.001);
const PNL1 = C2 - 10000;
const E2 = 106 * 1.001;
const SH2 = C2 / (E2 * 1.001);
const PNL2 = SH2 * 112 - C2;
const TOTAL_RETURN = (SH2 * 112) / 10000 - 1;
const MAX_DD = 105 / (106 * 1.001 * 1.001) - 1;
const CAGR = ((SH2 * 112) / 10000) ** (365.25 / 11) - 1;
const SHARPE = 9.351386961109; // reviewer, independently
const SHB = 10000 / (100 * 1.001 * 1.001);
const BENCH_DD = 105 / 109 - 1;
const BENCH_CAGR = 39.312096052; // reviewer, independently
const BENCH_SHARPE = 7.409175525957; // reviewer, independently

function close(actual: unknown, expected: number, tol = 1e-9): void {
	expect(typeof actual).toBe("number");
	const a = actual as number;
	expect(Math.abs(a - expected)).toBeLessThanOrEqual(
		tol * Math.max(1, Math.abs(expected)),
	);
}

function makeFixture(home: string): void {
	ensureLayout(home);
	const db = new Database(join(home, "series", "series.sqlite"));
	db.exec(readFileSync(findSql("schema_series.sql"), "utf8"));
	const obs = db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?)");
	const fetched = "2026-01-31T00:00:00Z";
	DAYS.forEach((d, i) => {
		obs.run("yahoo:TST:open_raw", d, `${d}T14:30:00Z`, OPENS[i], "", fetched);
		obs.run("yahoo:TST:close_raw", d, `${d}T21:00:00Z`, CLOSES[i], "", fetched);
		obs.run("test:sig", d, `${d}T20:00:00Z`, SIG[i], "", fetched);
	});
	obs.run(
		"yahoo:TST:close_raw",
		"2026-01-02",
		"2026-01-02T21:00:00Z",
		99,
		"",
		fetched,
	);
	obs.run("test:sig", "2026-01-02", "2026-01-02T20:00:00Z", 0, "", fetched);
	const ser = db.prepare("INSERT INTO series VALUES (?,?,?,?,?,?,?,?)");
	ser.run(
		"yahoo:TST:open_raw",
		"TST open",
		"yahoo",
		"USD",
		"daily",
		null,
		"h-yahoo",
		"",
	);
	ser.run(
		"yahoo:TST:close_raw",
		"TST close",
		"yahoo",
		"USD",
		"daily",
		null,
		"h-yahoo",
		"",
	);
	ser.run("test:sig", "signal", "user", "x", "daily", "P0D", "h-sig", "");
	db.close();
}

function mkCtx(home: string, engine: DataEngine, asOf = AS_OF): ToolContext {
	return {
		ledger: undefined as never,
		series: undefined as never,
		events: undefined as never,
		clock: () => DateTime.fromISO(asOf, { zone: "utc" }),
		dataengine: engine,
		home,
	};
}

function collectNums(v: unknown, out: Num[] = []): Num[] {
	if (Array.isArray(v)) for (const x of v) collectNums(x, out);
	else if (v !== null && typeof v === "object") {
		const o = v as Record<string, unknown>;
		if ("ref" in o && "value" in o && typeof o.ref === "string")
			out.push(o as unknown as Num);
		else for (const x of Object.values(o)) collectNums(x, out);
	}
	return out;
}

/** Every number in the result is a Num, and every Num resolves to exactly its value. */
function expectResolvable(ctx: ToolContext, out: unknown, runId: string) {
	const nums = collectNums(out);
	expect(nums.length).toBeGreaterThan(0);
	for (const n of nums) {
		expect(n.ref.startsWith(`bt:${runId}:`), n.ref).toBe(true);
		expect(resolveRef(ctx, n.ref), n.ref).toBe(n.value);
	}
}

/** No bare numbers outside Num objects, except the allowed keys. */
function bareNumbers(v: unknown, path = "", out: string[] = []): string[] {
	if (typeof v === "number") out.push(path);
	else if (Array.isArray(v))
		v.forEach((x, i) => {
			bareNumbers(x, `${path}/${i}`, out);
		});
	else if (v !== null && typeof v === "object") {
		const o = v as Record<string, unknown>;
		if ("ref" in o && "value" in o) return out;
		for (const [k, x] of Object.entries(o)) bareNumbers(x, `${path}/${k}`, out);
	}
	return out;
}

async function codeOf(p: Promise<unknown>) {
	try {
		await p;
	} catch (e) {
		if (e instanceof ToolError) return [e.code, e.rpcCode, e.message];
		throw e;
	}
	return null;
}

/** A fake engine that answers every request with the given JSON-RPC fields. */
function responder(fields: string): string[] {
	return [
		process.execPath,
		"-e",
		`require("node:readline").createInterface({input:process.stdin}).on("line",(l)=>{const {id}=JSON.parse(l);process.stdout.write(JSON.stringify({jsonrpc:"2.0",id,${fields}})+"\\n")})`,
	];
}

// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary result shapes
type Any = any;

describe.skipIf(!hasUv)("backtest tools on the real DataEngine", () => {
	let home: string;
	let engine: DataEngine;
	/** An engine that exits at once: any call to it fails with -32003. */
	let dead: DataEngine;
	let ctx: ToolContext;

	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), "hv-bt-"));
		makeFixture(home);
		engine = new DataEngine({
			dbPath: join(home, "series", "series.sqlite"),
		});
		dead = new DataEngine({
			dbPath: join(home, "series", "series.sqlite"),
			command: [process.execPath, "-e", "process.exit(3)"],
		});
		ctx = mkCtx(home, engine);
	});
	afterAll(async () => {
		await engine.close();
		await dead.close();
		rmSync(home, { recursive: true, force: true });
	});

	test("backtest_run matches the golden case and every number resolves", async () => {
		const r = (await callTool(ctx, "backtest_run", { rule: RULE }, [
			"backtest",
		])) as Any;
		expect(r.runId).toMatch(/^[0-9a-f]{16}$/);
		expect(r.asOf).toBe(AS_OF);
		expect(r.asset).toBe("TST");
		expect(r.kind).toBe("equity");
		expect(r.period).toEqual({ start: "2026-01-05", end: "2026-01-16" });
		expect(r.days.value).toBe(10);
		expect(r.warmup_end).toBe("2026-01-05");
		const m = r.metrics;
		close(m.total_return.value, TOTAL_RETURN, 1e-12);
		close(m.max_drawdown.value, MAX_DD, 1e-12);
		close(m.cagr.value, CAGR);
		close(m.sharpe.value, SHARPE);
		expect(m.exposure.value).toBe(0.6);
		expect(m.trades.value).toBe(1);
		expect(m.win_rate.value).toBe(1);
		const b = r.benchmark;
		close(b.total_return.value, (SHB * 112) / 10000 - 1, 1e-12);
		close(b.max_drawdown.value, BENCH_DD, 1e-12);
		close(b.cagr.value, BENCH_CAGR);
		close(b.sharpe.value, BENCH_SHARPE);
		expect(b.exposure.value).toBe(0.9);
		expect(b.trades.value).toBe(0);
		expect(b.win_rate.value).toBeNull();

		expect(r.trades).toHaveLength(2);
		expect(r.trades_truncated).toBe(false);
		const [t1, t2] = r.trades;
		expect(t1.entry_date).toBe("2026-01-07");
		expect(t1.exit_date).toBe("2026-01-13");
		close(t1.entry_price.value, E1, 1e-12);
		close(t1.exit_price.value, X1, 1e-12);
		close(t1.shares.value, SH1, 1e-12);
		close(t1.pnl.value, PNL1, 1e-12);
		close(t1.return.value, PNL1 / 10000, 1e-12);
		expect(t1.open).toBe(false);
		expect(t2.entry_date).toBe("2026-01-15");
		expect(t2.exit_date).toBeNull();
		expect(t2.exit_price.value).toBeNull();
		close(t2.pnl.value, PNL2, 1e-12);
		expect(t2.open).toBe(true);

		// all ten days are in January: one month-end sample, the final point
		expect(r.equity_monthly).toHaveLength(1);
		expect(r.equity_monthly[0].date).toBe("2026-01-16");
		close(r.equity_monthly[0].value.value, SH2 * 112, 1e-12);
		expect(r.equity_monthly[0].value.ref).toBe(
			`bt:${r.runId}:${encodeURIComponent("/result/equity/9/value")}`,
		);

		expect(r.warnings).toEqual([SAMPLE_1]);
		expect(r.data.map((d: Any) => d.id)).toEqual([
			"test:sig",
			"yahoo:TST:close_raw",
			"yahoo:TST:open_raw",
		]);
		expect(m.sharpe.ref).toBe(`bt:${r.runId}:%2Fresult%2Fmetrics%2Fsharpe`);
		expect(bareNumbers(r)).toEqual([]);
		expectResolvable(ctx, r, r.runId);

		const file = join(home, "runs", "backtests", `${r.runId}.json`);
		expect(existsSync(file)).toBe(true);
		const rec = JSON.parse(readFileSync(file, "utf8"));
		expect(Object.keys(rec)).toEqual(["kind", "rule", "asOf", "result"]);
		expect(rec.kind).toBe("backtest_run");
		expect(rec.asOf).toBe(AS_OF);
		expect(rec.rule).toEqual({
			...RULE,
			entry: "signal_true",
			exit: "signal_false",
			execution: "next_open",
			benchmark: "buy_and_hold",
			params: {},
		});
		expect(rec.result.equity).toHaveLength(10);
		expect(rec.result.benchmark_equity).toHaveLength(10);
	}, 60_000);

	test("the same rule again: same runId, record not rewritten", async () => {
		const a = (await callTool(
			ctx,
			"backtest_run",
			{ rule: RULE },
			"all",
		)) as Any;
		const file = join(home, "runs", "backtests", `${a.runId}.json`);
		const before = readFileSync(file);
		// key order and defaults do not change the identity of the run
		const reordered = {
			period: RULE.period,
			costs: { slippage_bps: 10, fee_bps: 10 },
			signal: RULE.signal,
			asset: "TST",
			entry: "signal_true",
		};
		const b = (await callTool(
			ctx,
			"backtest_run",
			{ rule: reordered },
			"all",
		)) as Any;
		expect(b.runId).toBe(a.runId);
		expect(b).toEqual(a);
		// omitted params and {} are the same run
		const c = (await callTool(
			ctx,
			"backtest_run",
			{ rule: { ...RULE, params: {} } },
			"all",
		)) as Any;
		expect(c.runId).toBe(a.runId);
		expect(readFileSync(file).equals(before)).toBe(true);
	}, 60_000);

	test("an existing record is reused without calling the engine", async () => {
		const a = (await callTool(
			ctx,
			"backtest_run",
			{ rule: RULE },
			"all",
		)) as Any;
		const offline = mkCtx(home, dead);
		const b = (await callTool(
			offline,
			"backtest_run",
			{ rule: RULE },
			"all",
		)) as Any;
		expect(b).toEqual(a);
		expect(dead.pid).toBeUndefined(); // never started
		// a run that has no record yet does need the engine
		const r = await codeOf(
			callTool(
				offline,
				"backtest_run",
				{ rule: { ...RULE, costs: { fee_bps: 2, slippage_bps: 2 } } },
				"all",
			),
		);
		expect(r?.slice(0, 2)).toEqual(["failed", -32003]);
	}, 60_000);

	test("an existing record is the source of truth and is never overwritten", async () => {
		const later = mkCtx(home, engine, "2026-01-21T00:00:00Z");
		const laterOffline = mkCtx(home, dead, "2026-01-21T00:00:00Z");
		const a = (await callTool(
			later,
			"backtest_run",
			{ rule: RULE },
			"all",
		)) as Any;
		expect(a.runId).not.toBe(
			((await callTool(ctx, "backtest_run", { rule: RULE }, "all")) as Any)
				.runId,
		);
		const file = join(home, "runs", "backtests", `${a.runId}.json`);
		const rec = JSON.parse(readFileSync(file, "utf8"));
		rec.result.metrics.sharpe = 123.5;
		const text = JSON.stringify(rec);
		writeFileSync(file, text);
		const b = (await callTool(
			laterOffline,
			"backtest_run",
			{ rule: RULE },
			"all",
		)) as Any;
		expect(b.metrics.sharpe.value).toBe(123.5);
		expect(readFileSync(file, "utf8")).toBe(text);
		expectResolvable(later, b, b.runId);
	}, 60_000);

	test("an existing record for a different request is a conflict, not swapped in", async () => {
		const at = "2026-01-22T00:00:00Z";
		const a = (await callTool(
			mkCtx(home, engine, at),
			"backtest_run",
			{ rule: RULE },
			"all",
		)) as Any;
		const file = join(home, "runs", "backtests", `${a.runId}.json`);
		const rec = JSON.parse(readFileSync(file, "utf8"));
		for (const tamper of [
			(x: Any) => {
				x.asOf = "2026-01-19T00:00:00Z";
			},
			(x: Any) => {
				x.rule.signal = 'series("test:sig") > 0.9';
			},
			(x: Any) => {
				x.rule.params = { n: 1 };
			},
			(x: Any) => {
				x.kind = "backtest_sweep";
			},
		]) {
			const bad = structuredClone(rec);
			tamper(bad);
			const text = JSON.stringify(bad);
			writeFileSync(file, text);
			const r = await codeOf(
				callTool(mkCtx(home, dead, at), "backtest_run", { rule: RULE }, "all"),
			);
			expect(r?.[0]).toBe("failed");
			expect(String(r?.[2])).toMatch(/^运行记录/);
			expect(readFileSync(file, "utf8")).toBe(text);
		}
		const bad = structuredClone(rec);
		bad.asOf = "2026-01-19T00:00:00Z";
		writeFileSync(file, JSON.stringify(bad));
		const r = await codeOf(
			callTool(mkCtx(home, dead, at), "backtest_run", { rule: RULE }, "all"),
		);
		expect(r).toEqual(["failed", -32003, "运行记录冲突"]);
	}, 60_000);

	test("an engine rule error is invalid_args with the engine's message", async () => {
		const r = await codeOf(
			callTool(
				ctx,
				"backtest_run",
				{ rule: { ...RULE, signal: 'series("nope:x") > 0' } },
				"all",
			),
		);
		expect(r?.slice(0, 2)).toEqual(["invalid_args", -32602]);
		expect(String(r?.[2])).toContain("nope:x");
	}, 60_000);

	test("backtest_sweep writes a record and every number resolves", async () => {
		const args = {
			rule: { ...RULE, signal: 'series("test:sig") > {t}' },
			grid: { t: [0.5, 2] },
			split: { train_end: "2026-01-09" },
		};
		const r = (await callTool(ctx, "backtest_sweep", args, [
			"backtest",
		])) as Any;
		expect(r.runId).toMatch(/^[0-9a-f]{16}$/);
		expect(r.asOf).toBe(AS_OF);
		expect(r.rows).toHaveLength(2);
		expect(r.rows.map((x: Any) => ({ t: x.params.t.value }))).toEqual([
			{ t: 0.5 },
			{ t: 2 },
		]);
		expect(r.rows[1].params.t.ref).toBe(
			`bt:${r.runId}:${encodeURIComponent("/result/rows/1/params/t")}`,
		);
		expect(Number.isInteger(r.best.value)).toBe(true);
		expect(r.best.ref).toBe(`bt:${r.runId}:%2Fresult%2Fbest`);
		expect(bareNumbers(r)).toEqual([]);
		expect(r.rows[0].test.sharpe.ref).toBe(
			`bt:${r.runId}:${encodeURIComponent("/result/rows/0/test/sharpe")}`,
		);
		expect(r.sensitivity.test_sharpe_same_sign_fraction).toHaveProperty("ref");
		expect(Array.isArray(r.warnings)).toBe(true);
		expectResolvable(ctx, r, r.runId);
		const rec = JSON.parse(
			readFileSync(join(home, "runs", "backtests", `${r.runId}.json`), "utf8"),
		);
		expect(Object.keys(rec)).toEqual([
			"kind",
			"rule",
			"grid",
			"split",
			"asOf",
			"result",
		]);
		expect(rec.kind).toBe("backtest_sweep");
		expect(rec.grid).toEqual(args.grid);
		expect(rec.split).toEqual(args.split);
		// reused from the record, without the engine
		const again = (await callTool(
			mkCtx(home, dead),
			"backtest_sweep",
			args,
			"all",
		)) as Any;
		expect(again).toEqual(r);
		expect(dead.pid).toBeUndefined();
		// grid/split are not backtest_run arguments
		const run = await codeOf(callTool(ctx, "backtest_run", args, "all"));
		expect(run?.[0]).toBe("invalid_args");
	}, 120_000);
});

describe("backtest tools without the real engine", () => {
	let home: string;
	const engines: DataEngine[] = [];
	const engine = (command: string[]) => {
		const e = new DataEngine({
			dbPath: join(home, "series", "series.sqlite"),
			command,
		});
		engines.push(e);
		return e;
	};
	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), "hv-bt2-"));
		ensureLayout(home);
	});
	afterEach(async () => {
		for (const e of engines.splice(0)) await e.close();
	});
	afterAll(() => rmSync(home, { recursive: true, force: true }));

	test("listTools has the backtest group", () => {
		expect(listTools(["backtest"]).map((t) => t.name)).toEqual([
			"backtest_run",
			"backtest_sweep",
		]);
		expect(listTools("all").map((t) => t.name)).toContain("backtest_sweep");
	});

	test("an invalid rule is invalid_args without calling the engine", async () => {
		const ctx = mkCtx(home, engine(responder('result:{"called":true}')));
		for (const rule of [
			{ ...RULE, costs: { fee_bps: 1000, slippage_bps: 1 } },
			{ ...RULE, period: { start: "2026-02-01", end: "2026-01-01" } },
			{ ...RULE, extra: 1 },
			{ ...RULE, signal: "x".repeat(501) },
		]) {
			const r = await codeOf(callTool(ctx, "backtest_run", { rule }, "all"));
			expect(r?.slice(0, 2)).toEqual(["invalid_args", -32602]);
		}
		const s = await codeOf(
			callTool(
				ctx,
				"backtest_sweep",
				{ rule: RULE, grid: {}, split: { train_end: "2026-01-09" } },
				"all",
			),
		);
		expect(s?.slice(0, 2)).toEqual(["invalid_args", -32602]);
		expect(engines[0]?.pid).toBeUndefined(); // never started
	});

	test("a series-only token is forbidden", async () => {
		const ctx = mkCtx(home, engine(responder("result:null")));
		const r = await codeOf(
			callTool(ctx, "backtest_run", { rule: RULE }, ["series"]),
		);
		expect(r?.slice(0, 2)).toEqual(["forbidden", -32002]);
		const s = await codeOf(callTool(ctx, "backtest_sweep", {}, ["series"]));
		expect(s?.slice(0, 2)).toEqual(["forbidden", -32002]);
	});

	test("an engine that exits at once is -32003 DataEngine 不可用", async () => {
		const ctx = mkCtx(
			home,
			engine([process.execPath, "-e", "process.exit(3)"]),
		);
		const r = await codeOf(
			callTool(ctx, "backtest_run", { rule: RULE }, "all"),
		);
		expect(r?.slice(0, 2)).toEqual(["failed", -32003]);
		expect(String(r?.[2])).toMatch(/^DataEngine 不可用：/);
		expect(String(r?.[2])).not.toContain(home);
	}, 30_000);

	test("an engine result of the wrong shape is failed, nothing recorded", async () => {
		const dir = join(home, "runs", "backtests");
		mkdirSync(dir, { recursive: true });
		const ctx = mkCtx(home, engine(responder('result:{"bogus":1}')));
		const r = await codeOf(
			callTool(ctx, "backtest_run", { rule: RULE }, "all"),
		);
		expect(r).toEqual(["failed", -32003, "DataEngine 返回格式不对"]);
		expect(readdirSync(dir)).toEqual([]);
		const s = await codeOf(
			callTool(
				ctx,
				"backtest_sweep",
				{ rule: RULE, grid: { t: [1] }, split: { train_end: "2026-01-09" } },
				"all",
			),
		);
		expect(s).toEqual(["failed", -32003, "DataEngine 返回格式不对"]);
		expect(readdirSync(dir)).toEqual([]);
	}, 30_000);

	test("an engine internal error is failed without its message", async () => {
		const ctx = mkCtx(
			home,
			engine(
				responder('error:{code:-32603,message:"boom /secret/path key=abc"}'),
			),
		);
		const r = await codeOf(
			callTool(ctx, "backtest_run", { rule: RULE }, "all"),
		);
		expect(r?.slice(0, 2)).toEqual(["failed", -32003]);
		expect(String(r?.[2])).not.toMatch(/secret|boom|abc/);
	}, 30_000);

	test("an engine -32602 is invalid_args with its message", async () => {
		const ctx = mkCtx(
			home,
			engine(responder('error:{code:-32602,message:"unknown series: a:b"}')),
		);
		const r = await codeOf(
			callTool(ctx, "backtest_run", { rule: RULE }, "all"),
		);
		expect(r).toEqual(["invalid_args", -32602, "unknown series: a:b"]);
	}, 30_000);
});

describe("resolveRef for bt refs", () => {
	let home: string;
	let ctx: ToolContext;
	const runId = "00112233aabbccdd";
	const ref = (pointer: string) => `bt:${runId}:${encodeURIComponent(pointer)}`;
	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), "hv-btref-"));
		const dir = join(home, "runs", "backtests");
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, `${runId}.json`),
			JSON.stringify({
				kind: "backtest_run",
				asOf: AS_OF,
				result: {
					metrics: { sharpe: 1.25, win_rate: null, "a/b": 2, "c~d": 3 },
					equity: [{ date: "2026-01-05", value: 10000 }],
					asset: "TST",
					flag: true,
				},
			}),
		);
		ctx = mkCtx(home, undefined as never);
	});
	afterAll(() => rmSync(home, { recursive: true, force: true }));

	test("reads values by JSON pointer", () => {
		expect(resolveRef(ctx, ref("/result/metrics/sharpe"))).toBe(1.25);
		expect(resolveRef(ctx, ref("/result/metrics/win_rate"))).toBeNull();
		expect(resolveRef(ctx, ref("/result/equity/0/value"))).toBe(10000);
		expect(resolveRef(ctx, ref("/result/asset"))).toBe("TST");
		expect(resolveRef(ctx, ref("/result/metrics/a~1b"))).toBe(2);
		expect(resolveRef(ctx, ref("/result/metrics/c~0d"))).toBe(3);
	});

	test("missing file, missing path or a non-scalar is RefNotFound", () => {
		for (const r of [
			`bt:ffffffffffffffff:${encodeURIComponent("/result")}`,
			ref("/result/metrics/nope"),
			ref("/result/equity/1/value"),
			ref("/result/equity/01/value"),
			ref("/result/equity/-1/value"),
			ref("/result/equity/length"),
			ref("/result/metrics/sharpe/x"),
			ref("/result/__proto__"),
			ref("/result/metrics/constructor"),
			ref("/result/metrics"),
			ref("/result/flag"),
			ref(""),
			ref("/result/metrics/a~2b"),
			ref("/result/metrics/a~"),
			ref("/result/metrics/c~d"),
		])
			expect(() => resolveRef(ctx, r), r).toThrow(RefNotFound);
	});

	test("a bad run id never touches the filesystem", () => {
		for (const r of [
			"bt:..%2F..%2Fetc%2Fpasswd:%2Fx",
			"bt:../../x:%2Fx",
			"bt:00112233AABBCCDD:%2Fresult",
		])
			expect(() => resolveRef(ctx, r)).toThrow(/invalid ref/);
	});
});

describe("run record helpers", () => {
	test("escapeToken and getPointer round-trip awkward keys", () => {
		const key = "a/b~c";
		expect(escapeToken(key)).toBe("a~1b~0c");
		const doc = { rows: [{ params: { [key]: 7, "~1": 8 } }] };
		expect(getPointer(doc, `/rows/0/params/${escapeToken(key)}`)).toBe(7);
		expect(getPointer(doc, `/rows/0/params/${escapeToken("~1")}`)).toBe(8);
	});

	test("getPointer rejects malformed escapes", () => {
		const doc = { "a~2b": 1, "a~": 2, "~": 3 };
		for (const p of ["/a~2b", "/a~", "/~", "/~x"])
			expect(typeof getPointer(doc, p)).toBe("symbol");
		expect(getPointer(doc, "/~0")).toBe(3);
	});

	test("monthEnds samples the last point of each month and the final point", () => {
		const dates = [
			"2026-01-29",
			"2026-01-30",
			"2026-02-02",
			"2026-02-27",
			"2026-03-02",
			"2026-03-03",
			"2026-03-17",
		];
		// Jan 30, Feb 27, and Mar 17 (the final point, not a month-end)
		expect(monthEnds(dates)).toEqual([1, 3, 6]);
		expect(monthEnds(["2026-01-05"])).toEqual([0]);
		expect(monthEnds([])).toEqual([]);
	});
});
