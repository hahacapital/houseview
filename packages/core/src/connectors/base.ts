import type {
	IsoDate,
	Observation,
	SeriesMeta,
	UtcString,
} from "@houseview/protocol";
import type { DateTime } from "luxon";
import type { SeriesStore } from "../store/series.js";
import { isoUtc } from "../time.js";

export type TestResult = { ok: boolean; detail: string };

export interface Connector {
	id: string;
	series(): SeriesMeta[];
	fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]>;
	normalize(rows: unknown[], fetchedAt: UtcString): Observation[];
	test(): Promise<TestResult>;
}

/**
 * Upsert metas, fetch, normalize, store. Returns the number of newly inserted rows.
 * Observations not yet available at `now` (e.g. an in-progress candle's close) are
 * dropped: the store ignores later writes for the same key, so storing a partial
 * value would make it permanent.
 */
export async function runConnector(
	c: Connector,
	store: SeriesStore,
	since: IsoDate,
	until: IsoDate | undefined,
	now: DateTime,
): Promise<number> {
	for (const m of c.series()) store.upsertSeries(m);
	const rows = await c.fetch(since, until);
	const asOf = isoUtc(now);
	const ready = c.normalize(rows, asOf).filter((o) => o.availableAt <= asOf);
	return store.addObservations(ready);
}
