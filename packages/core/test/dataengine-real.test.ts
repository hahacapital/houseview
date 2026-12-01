import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	zBacktestResult,
	zSignalsEvalResult,
	zSweepResult,
} from "@houseview/protocol";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataEngine } from "../src/index.js";
import { findSql } from "../src/store/series.js";
import {
	offlineEnv,
	REAL_ENGINE,
	requireRealEngine,
} from "./support/real-engine.js";

function weekdays(start: string, n: number): string[] {
	const out: string[] = [];
	const d = new Date(`${start}T00:00:00Z`);
	while (out.length < n) {
		if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6)
			out.push(d.toISOString().slice(0, 10));
		d.setUTCDate(d.getUTCDate() + 1);
	}
	return out;
}

describe.skipIf(REAL_ENGINE.skip)(
	"real DataEngine output matches the TS schemas",
	() => {
		let dir: string;
		let engine: DataEngine;
		const asOf = "2026-06-30T00:00:00Z";
		const rule = {
			asset: "ABC",
			signal: 'close("ABC") > sma(close("ABC"), {n}) and series("macro:M") > 0',
			period: { start: "2026-01-05", end: "2026-04-30" },
			params: { n: 3 },
		};

		beforeAll(() => {
			requireRealEngine();
			dir = mkdtempSync(join(tmpdir(), "hv-real-"));
			const db = new Database(join(dir, "t.db"));
			db.exec(readFileSync(findSql("schema_series.sql"), "utf8"));
			const obs = db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?)");
			const days = weekdays("2026-01-05", 80);
			days.forEach((d, i) => {
				const px = 100 + 10 * Math.sin(i / 3) + i * 0.1;
				obs.run(
					"yahoo:ABC:close_raw",
					d,
					`${d}T21:00:00Z`,
					px,
					"",
					`${d}T21:00:00Z`,
				);
				obs.run(
					"yahoo:ABC:open_raw",
					d,
					`${d}T14:30:00Z`,
					px - 1,
					"",
					`${d}T14:30:00Z`,
				);
			});
			// macro series: no meta row, two vintages for one month
			obs.run(
				"macro:M",
				"2025-12-01",
				"2026-01-10T00:00:00Z",
				1,
				"v1",
				"2026-01-10T00:00:00Z",
			);
			obs.run(
				"macro:M",
				"2026-01-01",
				"2026-02-10T00:00:00Z",
				2,
				"v1",
				"2026-02-10T00:00:00Z",
			);
			obs.run(
				"macro:M",
				"2026-01-01",
				"2026-03-10T00:00:00Z",
				2.5,
				"v2",
				"2026-03-10T00:00:00Z",
			);
			// split series: no meta row either
			obs.run(
				"yahoo:ABC:split",
				"2026-03-02",
				"2026-03-02T14:30:00Z",
				2,
				"",
				"2026-03-02T14:30:00Z",
			);
			// only the close series has a meta row
			db.prepare(
				"INSERT INTO series VALUES ('yahoo:ABC:close_raw','ABC','yahoo','USD','daily',NULL,'','')",
			).run();
			db.close();
			engine = new DataEngine({ dbPath: join(dir, "t.db"), env: offlineEnv() });
		});
		afterAll(async () => {
			await engine?.close();
			if (dir) rmSync(dir, { recursive: true, force: true });
		});

		it("backtest_run", async () => {
			const r = await engine.call("backtest_run", { rule, as_of: asOf });
			const parsed = zBacktestResult.parse(r);
			expect(parsed.data.some((d) => d.source === null)).toBe(true);
			expect(parsed.data.some((d) => d.revised)).toBe(true);
		}, 60_000);

		it("backtest_sweep", async () => {
			const r = await engine.call("backtest_sweep", {
				rule,
				grid: { n: [2, 3, 5] },
				split: { train_end: "2026-03-13" },
				as_of: asOf,
			});
			expect(zSweepResult.parse(r).rows).toHaveLength(3);
		}, 60_000);

		it("signals_eval", async () => {
			const r = await engine.call("signals_eval", {
				asset: "ABC",
				signal: 'close("ABC") > sma(close("ABC"), 3)',
				as_of: asOf,
			});
			const parsed = zSignalsEvalResult.parse(r);
			expect(parsed.previous).not.toBeNull();
		}, 60_000);
	},
);
