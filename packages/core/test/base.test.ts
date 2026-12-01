import { DateTime } from "luxon";
import { expect, test } from "vitest";
import { type Connector, runConnector } from "../src/connectors/base.js";
import { SqliteSeriesStore } from "../src/store/series.js";

test("runConnector drops observations not yet available at now", async () => {
	const now = DateTime.fromISO("2024-06-10T12:00:00Z", { zone: "utc" });
	const c: Connector = {
		id: "fake",
		series: () => [
			{
				id: "fake:x",
				name: "x",
				source: "fake",
				unit: "u",
				freq: "D",
				connectorHash: "",
				license: "",
			},
		],
		fetch: async () => [],
		normalize: (_rows, fetchedAt) =>
			(
				[
					["2024-06-09", "2024-06-09T00:00:00Z"],
					["2024-06-10", "2024-06-10T12:00:00Z"], // exactly now: kept
					["2024-06-11", "2024-06-11T00:00:00Z"], // future: dropped
				] as const
			).map(([obsDate, availableAt]) => ({
				seriesId: "fake:x",
				obsDate,
				availableAt,
				value: 1,
				vintage: "",
				fetchedAt,
			})),
		test: async () => ({ ok: true, detail: "" }),
	};
	const store = new SqliteSeriesStore(":memory:");
	const n = await runConnector(c, store, "2024-06-01", undefined, now);
	expect(n).toBe(2);
	const pts = store.query(["fake:x"], "2024-07-01T00:00:00Z")["fake:x"] ?? [];
	expect(pts.map((p) => p.obsDate)).toEqual(["2024-06-09", "2024-06-10"]);
});
