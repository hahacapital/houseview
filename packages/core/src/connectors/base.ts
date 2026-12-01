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

/** Upsert metas, fetch, normalize, store. Returns the number of newly inserted rows. */
export async function runConnector(
	c: Connector,
	store: SeriesStore,
	since: IsoDate,
	until: IsoDate | undefined,
	now: DateTime,
): Promise<number> {
	for (const m of c.series()) store.upsertSeries(m);
	const rows = await c.fetch(since, until);
	return store.addObservations(c.normalize(rows, isoUtc(now)));
}
