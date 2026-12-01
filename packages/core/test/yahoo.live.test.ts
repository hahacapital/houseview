import { DateTime } from "luxon";
import { expect, test } from "vitest";
import { runConnector } from "../src/connectors/base.js";
import { YahooDaily } from "../src/connectors/market/yahoo.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { addDays, etDate, isoUtc } from "../src/time.js";

test("live: SPY last 10 days has at least 5 points", async () => {
	const now = DateTime.utc();
	const store = new SqliteSeriesStore(":memory:");
	await runConnector(
		new YahooDaily(["SPY"], () => now),
		store,
		addDays(etDate(now), -10),
		undefined,
		now,
	);
	const pts = store.query(
		["yahoo:SPY:close_raw"],
		isoUtc(now.plus({ days: 1 })),
	);
	expect(pts["yahoo:SPY:close_raw"]?.length).toBeGreaterThanOrEqual(5);
}, 30_000);
