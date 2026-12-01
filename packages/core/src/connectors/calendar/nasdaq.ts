import type { CalendarEvent, IsoDate, UtcString } from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import { addDays } from "../../time.js";
import { PartialFetchError, type TestResult } from "../base.js";
import type { EventConnector } from "../events.js";
import { getJson } from "../http.js";

const zResponse = z.object({
	data: z
		.object({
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
		})
		.nullable(),
});

interface Row {
	symbol: string;
	eventDate: IsoDate;
	time: string;
	eps: string;
	fiscal: string;
}

const EPS_RE =
	/^\s*(\()?\s*(-)?\s*\$?\s*(-)?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)\s*(\))?\s*$/;

/**
 * "$2.41" -> 2.41; "($0.12)", "-$0.12", "$-0.12" -> -0.12; "" -> null.
 * Anything else (stray characters, a '-' after the digits, unbalanced
 * parentheses, two signs) is null rather than a guess.
 */
export function parseEps(s: string): number | null {
	const m = EPS_RE.exec(s);
	if (!m) return null;
	const [, open, minusA, minusB, digits, close] = m;
	if (Boolean(open) !== Boolean(close)) return null;
	if (minusA && minusB) return null;
	const n = Number((digits as string).replace(/,/g, ""));
	if (!Number.isFinite(n)) return null;
	return open || minusA || minusB ? -n : n;
}

const timeOfDay = (t: string): CalendarEvent["timeOfDay"] =>
	t === "time-pre-market"
		? "pre"
		: t === "time-after-hours"
			? "post"
			: "unknown";

export const MAX_RANGE_DAYS = 92;
const SPACING_MS = 250;

export interface NasdaqOptions {
	sleep?: (ms: number) => Promise<void>;
	nowMs?: () => number;
}

export class NasdaqEarnings implements EventConnector {
	readonly id = "nasdaq_earnings";
	readonly kind = "calendar" as const;

	private readonly watch: Set<string>;

	private last: number | undefined;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly nowMs: () => number;

	constructor(symbols: string[], opts: NasdaqOptions = {}) {
		this.watch = new Set(symbols);
		this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
		this.nowMs = opts.nowMs ?? Date.now;
	}

	async fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]> {
		const end = until ?? addDays(since, 30);
		const span = DateTime.fromISO(end, { zone: "utc" }).diff(
			DateTime.fromISO(since, { zone: "utc" }),
			"days",
		).days;
		if (span > MAX_RANGE_DAYS) {
			throw new Error(
				`nasdaq earnings range ${since}..${end} exceeds ${MAX_RANGE_DAYS} days`,
			);
		}
		const out: Row[] = [];
		const failed: string[] = [];
		for (let d = since; d <= end; d = addDays(d, 1)) {
			if (DateTime.fromISO(d, { zone: "utc" }).weekday > 5) continue;
			try {
				if (this.last !== undefined) {
					const wait = this.last + SPACING_MS - this.nowMs();
					if (wait > 0) await this.sleep(wait);
				}
				this.last = this.nowMs();
				const body = zResponse.parse(
					await getJson(
						`https://api.nasdaq.com/api/calendar/earnings?date=${d}`,
					),
				);
				for (const r of body.data?.rows ?? []) {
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
			// One id per observed version, so a `cal` ref names exactly this one.
			id: `nasdaq:${r.symbol}:${r.fiscal}:${r.eventDate}:${fetchedAt.replace(/[-:]/g, "")}`,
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
