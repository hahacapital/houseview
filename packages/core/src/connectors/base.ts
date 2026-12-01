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
 * Thrown by `fetch` when some items (e.g. symbols) failed: `rows` holds what
 * did succeed. runConnector stores those rows, sets `added`, and rethrows so
 * the caller still reports the failure.
 */
export class PartialFetchError extends Error {
	added: number | undefined;

	constructor(
		message: string,
		readonly rows: unknown[],
	) {
		super(message);
		this.name = "PartialFetchError";
	}
}

/**
 * Upsert metas, fetch, normalize, store. Returns the number of newly inserted rows
 * (on a PartialFetchError the good rows are stored first, then it is rethrown).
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
	let rows: unknown[];
	let partial: PartialFetchError | undefined;
	try {
		rows = await c.fetch(since, until);
	} catch (e) {
		if (!(e instanceof PartialFetchError)) throw e;
		rows = e.rows;
		partial = e;
	}
	const asOf = isoUtc(now);
	const ready = c.normalize(rows, asOf).filter((o) => o.availableAt <= asOf);
	const added = store.addObservations(ready);
	if (partial) {
		partial.added = added;
		throw partial;
	}
	return added;
}
