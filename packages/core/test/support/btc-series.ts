import { readFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { ensureLayout } from "../../src/paths.js";
import { findSql } from "../../src/store/series.js";

/**
 * A long daily crypto history shaped like BTC: every calendar day from
 * `start` to `end`, a deterministic random walk (no network). Backtests on it
 * have the same size as a real "BTC since 2018" run: ~3,250 days and, with a
 * short moving average, a few hundred trades.
 */
export function makeBtcFixture(
	home: string,
	start = "2018-01-01",
	end = "2026-12-06",
): number {
	ensureLayout(home);
	const db = new Database(join(home, "series", "series.sqlite"));
	db.exec(readFileSync(findSql("schema_series.sql"), "utf8"));
	const ser = db.prepare("INSERT INTO series VALUES (?,?,?,?,?,?,?,?)");
	for (const f of ["open", "close"])
		ser.run(
			`coinbase:BTC-USD:${f}`,
			`BTC ${f}`,
			"coinbase",
			"USD",
			"daily",
			null,
			"h-cb",
			"",
		);
	const obs = db.prepare("INSERT INTO observations VALUES (?,?,?,?,?,?)");
	let seed = 42;
	const rnd = () => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31;
		return seed / 2 ** 31;
	};
	let price = 13657.2;
	let n = 0;
	const last = DateTime.fromISO(end, { zone: "utc" });
	db.transaction(() => {
		for (
			let d = DateTime.fromISO(start, { zone: "utc" });
			d <= last;
			d = d.plus({ days: 1 })
		) {
			const day = d.toISODate() as string;
			const avail = d
				.plus({ days: 1 })
				.toISO({ suppressMilliseconds: true }) as string;
			const open = price;
			price = Math.max(100, price * (1 + (rnd() - 0.49) * 0.07));
			obs.run(
				"coinbase:BTC-USD:open",
				day,
				avail,
				open,
				"",
				"2026-12-07T00:00:00Z",
			);
			obs.run(
				"coinbase:BTC-USD:close",
				day,
				avail,
				price,
				"",
				"2026-12-07T00:00:00Z",
			);
			n++;
		}
	})();
	db.close();
	return n;
}
