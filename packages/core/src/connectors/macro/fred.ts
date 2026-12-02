import type {
	IsoDate,
	Observation,
	SeriesMeta,
	UtcString,
} from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import type { SecretProvider } from "../../secrets.js";
import { atEt, isoUtc } from "../../time.js";
import type { Connector, TestResult } from "../base.js";
import { getJson } from "../http.js";
import { DEFAULT_MACRO } from "../registry.js";

export const RELEASE_TIMES: Record<string, string> = {
	CPIAUCSL: "08:30",
	PAYEMS: "08:30",
	UNRATE: "08:30",
};

const zObs = z.object({
	count: z.number().int().nonnegative().optional(),
	observations: z.array(
		z.object({
			realtime_start: z.string(),
			date: z.string(),
			value: z.string(),
		}),
	),
});

interface Row {
	seriesId: string;
	obsDate: IsoDate;
	vintage: IsoDate;
	value: number;
}

/**
 * FRED refuses a realtime period holding more than 2000 vintage dates, and a
 * daily series gets one vintage per business day; five years stays under it.
 */
const WINDOW_YEARS = 5;

/** Realtime periods from `since` to the open end, each at most WINDOW_YEARS long. */
function realtimeWindows(since: IsoDate, today: DateTime): [string, string][] {
	const out: [string, string][] = [];
	let start = DateTime.fromISO(since, { zone: "utc" });
	for (;;) {
		const next = start.plus({ years: WINDOW_YEARS });
		if (next > today) {
			out.push([start.toFormat("yyyy-MM-dd"), "9999-12-31"]);
			return out;
		}
		out.push([
			start.toFormat("yyyy-MM-dd"),
			next.minus({ days: 1 }).toFormat("yyyy-MM-dd"),
		]);
		start = next;
	}
}

export class FredAlfred implements Connector {
	readonly id = "fred";

	constructor(
		private readonly seriesIds: string[],
		private readonly secrets: SecretProvider,
		private readonly now: () => DateTime = () => DateTime.utc(),
	) {}

	series(): SeriesMeta[] {
		return this.seriesIds.map((id) => {
			const d = DEFAULT_MACRO.find((m) => m.id === id);
			return {
				id: `fred:${id}`,
				name: d?.name ?? id,
				source: "fred",
				unit: d?.unit ?? "",
				freq: d?.freq ?? "D",
				connectorHash: "",
				license: "",
			};
		});
	}

	async fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]> {
		const key = this.secrets.get("fred", "fred");
		const out: Row[] = [];
		for (const id of this.seriesIds) {
			for (const o of await this.observations(id, key, since, until)) {
				if (o.value === ".") continue;
				const value = Number(o.value);
				if (!Number.isFinite(value)) continue;
				out.push({
					seriesId: id,
					obsDate: o.date,
					vintage: o.realtime_start,
					value,
				});
			}
		}
		return out;
	}

	/**
	 * All vintages of one series observed from `since`, read window by window.
	 * An observation dated on or after `since` has no vintage before it, so the
	 * realtime period can start there. A row still valid at a window boundary
	 * comes back again clamped to the next window's start with the same value;
	 * those repeats are dropped.
	 */
	private async observations(
		id: string,
		key: string,
		since: IsoDate,
		until: IsoDate | undefined,
	): Promise<z.infer<typeof zObs>["observations"]> {
		const rows: z.infer<typeof zObs>["observations"] = [];
		for (const w of realtimeWindows(since, this.now())) {
			rows.push(...(await this.window(id, key, since, until, w)));
		}
		rows.sort((a, b) =>
			a.date === b.date
				? a.realtime_start.localeCompare(b.realtime_start)
				: a.date.localeCompare(b.date),
		);
		return rows.filter((r, i) => {
			const prev = rows[i - 1];
			return !(prev && prev.date === r.date && prev.value === r.value);
		});
	}

	/** One realtime window, following `offset` until `count` rows are read. */
	private async window(
		id: string,
		key: string,
		since: IsoDate,
		until: IsoDate | undefined,
		[realtimeStart, realtimeEnd]: [string, string],
	): Promise<z.infer<typeof zObs>["observations"]> {
		const all: z.infer<typeof zObs>["observations"] = [];
		for (;;) {
			const params = new URLSearchParams({
				series_id: id,
				api_key: key,
				file_type: "json",
				realtime_start: realtimeStart,
				realtime_end: realtimeEnd,
				observation_start: since,
				offset: String(all.length),
			});
			if (until) params.set("observation_end", until);
			const body = zObs.parse(
				await getJson(
					`https://api.stlouisfed.org/fred/series/observations?${params}`,
					{ redact: ["api_key"] },
				),
			);
			all.push(...body.observations);
			if (body.count === undefined || all.length >= body.count) return all;
			if (body.observations.length === 0) {
				throw new Error(
					`FRED ${id}: got ${all.length} of ${body.count} observations (server stopped returning rows)`,
				);
			}
		}
	}

	normalize(rows: unknown[], fetchedAt: UtcString): Observation[] {
		return (rows as Row[]).map((r) => ({
			seriesId: `fred:${r.seriesId}`,
			obsDate: r.obsDate,
			availableAt: isoUtc(
				atEt(r.vintage, RELEASE_TIMES[r.seriesId] ?? "23:59"),
			),
			value: r.value,
			vintage: r.vintage,
			fetchedAt,
		}));
	}

	async test(): Promise<TestResult> {
		const id = this.seriesIds[0];
		if (!id) return { ok: false, detail: "no series configured" };
		try {
			const rows = await this.fetch(
				DateTime.utc().minus({ days: 400 }).toFormat("yyyy-MM-dd"),
			);
			return { ok: rows.length > 0, detail: `${rows.length} rows` };
		} catch (e) {
			return { ok: false, detail: e instanceof Error ? e.message : String(e) };
		}
	}
}
