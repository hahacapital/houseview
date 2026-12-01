import { readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { ensureLayout } from "../../src/paths.js";
import { findSql } from "../../src/store/series.js";

// The Task 6 golden case (dataengine/tests/test_backtest.py), shared by core and cli tests.
export const DAYS = [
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
export const OPENS = [100, 100, 102, 105, 104, 107, 110, 108, 106, 109];
export const CLOSES = [100, 101, 104, 103, 106, 108, 109, 107, 105, 112];
export const SIG = [0, 1, 1, 1, 1, 0, 0, 1, 1, 1];

export const GOLDEN_RULE = {
	asset: "TST",
	signal: 'series("test:sig") > 0.5',
	costs: { fee_bps: 10, slippage_bps: 10 },
	period: { start: "2026-01-05", end: "2026-01-16" },
};

/** Hand arithmetic for the golden total return (fee 0.001, slippage 0.001). */
export const GOLDEN_TOTAL_RETURN = (() => {
	const sh1 = 10000 / (102 * 1.001 * 1.001);
	const c2 = sh1 * (110 * 0.999) * (1 - 0.001);
	return ((c2 / (106 * 1.001 * 1.001)) * 112) / 10000 - 1;
})();

/** Builds <home>/series/series.sqlite holding the golden case. */
export function makeFixture(home: string): void {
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
