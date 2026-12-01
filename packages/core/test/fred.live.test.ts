import { DateTime } from "luxon";
import { expect, test } from "vitest";
import { runConnector } from "../src/connectors/base.js";
import { FredAlfred } from "../src/connectors/macro/fred.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { isoUtc } from "../src/time.js";

test.skipIf(!process.env.FRED_API_KEY)(
	"live: UNRATE since 2023 has at least 12 points",
	async () => {
		const now = DateTime.utc();
		const store = new SqliteSeriesStore(":memory:");
		await runConnector(
			new FredAlfred(["UNRATE"], new EnvSecretProvider()),
			store,
			"2023-01-01",
			undefined,
			now,
		);
		const pts = store.query(["fred:UNRATE"], isoUtc(now));
		expect(pts["fred:UNRATE"]?.length).toBeGreaterThanOrEqual(12);
	},
	30_000,
);
