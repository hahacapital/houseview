import type {
	CalendarEvent,
	IsoDate,
	NewsItem,
	UtcString,
} from "@houseview/protocol";
import type { DateTime } from "luxon";
import type { EventStore } from "../store/events.js";
import { isoUtc } from "../time.js";
import { PartialFetchError, type TestResult } from "./base.js";

export interface EventConnector {
	id: string;
	kind: "news" | "calendar";
	fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]>;
	normalize(
		rows: unknown[],
		fetchedAt: UtcString,
	): { news: NewsItem[]; calendar: CalendarEvent[] };
	test(): Promise<TestResult>;
}

/**
 * Fetch, normalize, store news and calendar events. On a PartialFetchError the
 * good rows are stored first, then it is rethrown. Items whose availableAt is
 * after `now` are dropped.
 */
export async function runEventConnector(
	c: EventConnector,
	store: EventStore,
	since: IsoDate,
	until: IsoDate | undefined,
	now: DateTime,
): Promise<{ news: number; calendar: number }> {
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
	const { news, calendar } = c.normalize(rows, asOf);
	const added = {
		news: store.addNews(news.filter((n) => n.availableAt <= asOf)),
		calendar: store.addCalendar(calendar.filter((e) => e.availableAt <= asOf)),
	};
	if (partial) {
		partial.added = added.news + added.calendar;
		throw partial;
	}
	return added;
}
