import { DateTime } from "luxon";
import { expect, test } from "vitest";
import { runConnector } from "../src/connectors/base.js";
import { CoinbaseDaily } from "../src/connectors/market/coinbase.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { addDays, isoUtc } from "../src/time.js";

test("live: BTC-USD last 10 days has at least 5 points", async () => {
	const now = DateTime.utc();
	const store = new SqliteSeriesStore(":memory:");
	await runConnector(
		new CoinbaseDaily(["BTC-USD"], () => now),
		store,
		addDays(now.toFormat("yyyy-MM-dd"), -10),
		undefined,
		now,
	);
	const pts = store.query(
		["coinbase:BTC-USD:close"],
		isoUtc(now.plus({ days: 1 })),
	);
	expect(pts["coinbase:BTC-USD:close"]?.length).toBeGreaterThanOrEqual(5);
}, 30_000);
