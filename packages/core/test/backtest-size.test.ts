// Backlog #82: a long daily backtest must come back small enough for an agent
// to read in one go, and every number in it must still resolve through its ref.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DateTime } from "luxon";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DataEngine } from "../src/dataengine/supervisor.js";
import { ensureLayout } from "../src/paths.js";
import type { ToolContext } from "../src/tools/context.js";
import { callTool } from "../src/tools/registry.js";
import { bareNumbers, expectResolvable } from "./support/bt-refs.js";
import { makeBtcFixture } from "./support/btc-series.js";
import {
	offlineEnv,
	REAL_ENGINE,
	requireRealEngine,
} from "./support/real-engine.js";

/** The default answer, in JSON characters. Before #82 the MA20 case was ~130,000. */
const DEFAULT_MAX = 8_000;
/** The largest slice one call can ask for (20 trades, 60 curve points, 10 full rows). */
const LARGEST_MAX = 30_000;

// biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary result shapes
type Any = any;

const size = (v: unknown) => JSON.stringify(v).length;

function mkCtx(home: string, engine: DataEngine): ToolContext {
	return {
		ledger: undefined as never,
		series: undefined as never,
		events: undefined as never,
		clock: () => DateTime.fromISO("2026-12-07T12:00:00Z", { zone: "utc" }),
		dataengine: engine,
		home,
	};
}

const PERIOD = { start: "2018-01-01", end: "2026-12-06" };
const MA = (n: number | string) => `close("BTC") > sma(close("BTC"), ${n})`;

describe.skipIf(REAL_ENGINE.skip)(
	"backtest result size on daily BTC since 2018",
	() => {
		let home: string;
		let engine: DataEngine;
		let ctx: ToolContext;
		beforeAll(() => {
			requireRealEngine();
			home = mkdtempSync(join(tmpdir(), "hv-btsize-"));
			expect(makeBtcFixture(home, PERIOD.start, PERIOD.end)).toBeGreaterThan(
				3200,
			);
			engine = new DataEngine({
				dbPath: join(home, "series", "series.sqlite"),
				env: offlineEnv(),
			});
			ctx = mkCtx(home, engine);
		});
		afterAll(async () => {
			await engine?.close();
			if (home) rmSync(home, { recursive: true, force: true });
		});

		test("the default backtest_run answer stays small with hundreds of trades", async () => {
			const rule = { asset: "BTC", signal: MA(20), period: PERIOD };
			const r = (await callTool(ctx, "backtest_run", { rule }, [
				"backtest",
			])) as Any;
			expect(r.kind).toBe("crypto");
			expect(r.metrics.trades.value).toBeGreaterThan(200);
			expect(size(r)).toBeLessThan(DEFAULT_MAX);
			expect(r.trades).toHaveLength(5);
			expect(r.trades_more).toBe(true);
			// year ends 2018–2025 and the final day, strategy beside buy-and-hold
			expect(r.equity.map((e: Any) => e.date)).toEqual([
				...Array.from({ length: 8 }, (_, i) => `${2018 + i}-12-31`),
				"2026-12-06",
			]);
			for (const e of r.equity) expect(e.buy_and_hold).not.toBeNull();
			expect(bareNumbers(r)).toEqual([]);
			expectResolvable(ctx, r, r.runId);

			const big = (await callTool(
				ctx,
				"backtest_run",
				{
					rule,
					trades: { order: "worst", limit: 20 },
					equity: { every: "month" },
				},
				["backtest"],
			)) as Any;
			expect(big.runId).toBe(r.runId);
			expect(big.trades).toHaveLength(20);
			expect(big.equity).toHaveLength(60);
			expect(big.equity_truncated).toBe(true);
			expect(big.equity.at(-1).date).toBe("2026-12-06");
			expect(size(big)).toBeLessThan(LARGEST_MAX);
			expect(bareNumbers(big)).toEqual([]);
			expectResolvable(ctx, big, r.runId);
		}, 120_000);

		test("the default backtest_sweep answer stays small", async () => {
			const args = {
				rule: {
					asset: "BTC",
					signal: MA("{n}"),
					params: { n: 50 },
					period: PERIOD,
				},
				grid: { n: Array.from({ length: 20 }, (_, i) => 10 * (i + 1)) },
				split: { train_end: "2023-12-31" },
			};
			const r = (await callTool(ctx, "backtest_sweep", args, [
				"backtest",
			])) as Any;
			expect(size(r)).toBeLessThan(DEFAULT_MAX);
			expect(r.rows).toHaveLength(10);
			expect(r.rows_more).toBe(true);
			expect(r.best_row.params.n.value).toBe(10 * (r.best.value + 1));
			expect(bareNumbers(r)).toEqual([]);
			expectResolvable(ctx, r, r.runId);
			const full = (await callTool(
				ctx,
				"backtest_sweep",
				{ ...args, rows: { offset: 10, limit: 10, full: true } },
				["backtest"],
			)) as Any;
			expect(full.rows[0].params.n.value).toBe(110);
			expect(full.rows_more).toBe(false);
			expect(size(full)).toBeLessThan(LARGEST_MAX);
			expectResolvable(ctx, full, r.runId);
		}, 180_000);
	},
);

describe("backtest_sweep size with the largest grid", () => {
	let home: string;
	let engine: DataEngine;
	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), "hv-btsize2-"));
		ensureLayout(home);
		const fake = fileURLToPath(
			new URL("./support/fake-engine.mjs", import.meta.url),
		);
		engine = new DataEngine({
			dbPath: join(home, "series", "series.sqlite"),
			command: [process.execPath, fake, "--backtest", "--rows=200"],
		});
	});
	afterAll(async () => {
		await engine?.close();
		rmSync(home, { recursive: true, force: true });
	});

	test("200 combinations: default, widest brief page and full page are bounded", async () => {
		const ctx = mkCtx(home, engine);
		const args = {
			rule: {
				asset: "TST",
				signal: "{n} > 0",
				period: { start: "2026-01-05", end: "2026-01-16" },
			},
			grid: { n: Array.from({ length: 200 }, (_, i) => i) },
			split: { train_end: "2026-01-09" },
		};
		const call = async (rows?: unknown) =>
			(await callTool(
				ctx,
				"backtest_sweep",
				rows === undefined ? args : { ...args, rows },
				"all",
			)) as Any;
		const r = await call();
		expect(size(r)).toBeLessThan(DEFAULT_MAX);
		expect(r.best_row.params.n.value).toBe(199);
		const wide = await call({ offset: 150, limit: 50 });
		expect(wide.rows).toHaveLength(50);
		expect(wide.rows_more).toBe(false);
		expect(size(wide)).toBeLessThan(LARGEST_MAX);
		const full = await call({ offset: 190, limit: 10, full: true });
		expect(size(full)).toBeLessThan(LARGEST_MAX);
		for (const out of [r, wide, full]) {
			expect(bareNumbers(out)).toEqual([]);
			expectResolvable(ctx, out, r.runId);
		}
	}, 30_000);
});
