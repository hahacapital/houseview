import type { CalendarEvent, IsoDate, UtcString } from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import { addDays, type Clock } from "../../time.js";
import { PartialFetchError, type TestResult } from "../base.js";
import type { EventConnector } from "../events.js";
import { getJson } from "../http.js";

const zResponse = z.object({
	data: z.object({
		rows: z
			.array(
				z.object({
					symbol: z.string(),
					time: z.string().nullish(),
					epsForecast: z.string().nullish(),
					fiscalQuarterEnding: z.string().nullish(),
				}),
			)
			.nullable(),
	}),
});

interface Row {
	symbol: string;
	eventDate: IsoDate;
	time: string;
	eps: string;
	fiscal: string;
}

/** "$2.41" -> 2.41, "($0.12)" -> -0.12, "" -> null. */
export function parseEps(s: string): number | null {
	const t = s.trim();
	if (t === "") return null;
	const neg = /^\(.*\)$/.test(t) || t.startsWith("-");
	const n = Number(t.replace(/[()$,\s-]/g, ""));
	if (!Number.isFinite(n)) return null;
	return neg ? -n : n;
}

const timeOfDay = (t: string): CalendarEvent["timeOfDay"] =>
	t === "time-pre-market"
		? "pre"
		: t === "time-after-hours"
			? "post"
			: "unknown";

export class NasdaqEarnings implements EventConnector {
	readonly id = "nasdaq_earnings";

	private readonly watch: Set<string>;

	constructor(symbols: string[], _now: Clock) {
		this.watch = new Set(symbols);
	}

	async fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]> {
		const end = until ?? addDays(since, 30);
		const out: Row[] = [];
		const failed: string[] = [];
		for (let d = since; d <= end; d = addDays(d, 1)) {
			if (DateTime.fromISO(d, { zone: "utc" }).weekday > 5) continue;
			try {
				const body = zResponse.parse(
					await getJson(
						`https://api.nasdaq.com/api/calendar/earnings?date=${d}`,
					),
				);
				for (const r of body.data.rows ?? []) {
					if (!this.watch.has(r.symbol)) continue;
					out.push({
						symbol: r.symbol,
						eventDate: d,
						time: r.time ?? "",
						eps: r.epsForecast ?? "",
						fiscal: r.fiscalQuarterEnding ?? "",
					});
				}
			} catch (e) {
				failed.push(`${d}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (failed.length > 0) {
			throw new PartialFetchError(
				`nasdaq earnings failed for ${failed.join("; ")}`,
				out,
			);
		}
		return out;
	}

	normalize(rows: unknown[], fetchedAt: UtcString) {
		const calendar: CalendarEvent[] = (rows as Row[]).map((r) => ({
			id: `nasdaq:${r.symbol}:${r.fiscal}:${r.eventDate}`,
			source: "nasdaq",
			symbol: r.symbol,
			kind: "earnings",
			eventDate: r.eventDate,
			timeOfDay: timeOfDay(r.time),
			fiscalPeriod: r.fiscal === "" ? null : r.fiscal,
			epsForecast: parseEps(r.eps),
			availableAt: fetchedAt,
			fetchedAt,
		}));
		return { news: [], calendar };
	}

	async test(): Promise<TestResult> {
		try {
			const rows = await this.fetch("1970-01-01", "1970-01-01");
			return { ok: true, detail: `${rows.length} rows` };
		} catch (e) {
			return { ok: false, detail: e instanceof Error ? e.message : String(e) };
		}
	}
}
