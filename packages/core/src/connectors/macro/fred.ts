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

export class FredAlfred implements Connector {
	readonly id = "fred";

	constructor(
		private readonly seriesIds: string[],
		private readonly secrets: SecretProvider,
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

	/** All observation rows of one series, following `offset` until `count` rows are read. */
	private async observations(
		id: string,
		key: string,
		since: IsoDate,
		until: IsoDate | undefined,
	): Promise<z.infer<typeof zObs>["observations"]> {
		const all: z.infer<typeof zObs>["observations"] = [];
		for (;;) {
			const params = new URLSearchParams({
				series_id: id,
				api_key: key,
				file_type: "json",
				realtime_start: "1776-07-04",
				realtime_end: "9999-12-31",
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
