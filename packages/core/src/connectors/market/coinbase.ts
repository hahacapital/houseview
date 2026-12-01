import type {
	IsoDate,
	Observation,
	SeriesMeta,
	UtcString,
} from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import { addDays, type Clock, isoUtc } from "../../time.js";
import type { Connector, TestResult } from "../base.js";
import { getJson } from "../http.js";

/** [time, low, high, open, close, volume], newest first. */
const zCandles = z.array(
	z.tuple([
		z.number(),
		z.number(),
		z.number(),
		z.number(),
		z.number(),
		z.number(),
	]),
);
const zErr = z.object({ message: z.string() });

const MAX_DAYS = 300;
type Kind = "open" | "close";
interface Row {
	product: string;
	kind: Kind;
	date: IsoDate;
	value: number;
}

const utcDay = (epoch: number): IsoDate =>
	DateTime.fromSeconds(epoch, { zone: "utc" }).toFormat("yyyy-MM-dd");
const midnight = (d: IsoDate): UtcString => `${d}T00:00:00Z`;

export class CoinbaseDaily implements Connector {
	readonly id = "coinbase";

	constructor(
		private readonly products: string[],
		private readonly now: Clock,
	) {}

	series(): SeriesMeta[] {
		return this.products.flatMap((p) =>
			(["open", "close"] as const).map((kind) => ({
				id: `coinbase:${p}:${kind}`,
				name: `${p} ${kind} (Coinbase)`,
				source: "coinbase",
				unit: "USD",
				freq: "D" as const,
				connectorHash: "",
				license: "",
			})),
		);
	}

	/** Contiguous, non-overlapping windows of at most MAX_DAYS days. */
	private windows(since: IsoDate, until: IsoDate): [IsoDate, IsoDate][] {
		const out: [IsoDate, IsoDate][] = [];
		for (let s = since; s <= until; ) {
			const last = addDays(s, MAX_DAYS - 1);
			const e = last < until ? last : until;
			out.push([s, e]);
			s = addDays(e, 1);
		}
		return out;
	}

	async fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]> {
		const end = until ?? this.now().toUTC().toFormat("yyyy-MM-dd");
		const out: Row[] = [];
		for (const product of this.products) {
			for (const [s, e] of this.windows(since, end)) {
				const body = await getJson(
					`https://api.exchange.coinbase.com/products/${encodeURIComponent(product)}/candles?granularity=86400&start=${midnight(s)}&end=${midnight(e)}`,
				);
				const err = zErr.safeParse(body);
				if (err.success)
					throw new Error(`Coinbase error for ${product}: ${err.data.message}`);
				for (const [time, , , open, close] of zCandles.parse(body)) {
					const date = utcDay(time);
					if (date < s || date > e) continue;
					out.push({ product, kind: "open", date, value: open });
					out.push({ product, kind: "close", date, value: close });
				}
			}
		}
		return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
	}

	normalize(rows: unknown[], fetchedAt: UtcString): Observation[] {
		return (rows as Row[])
			.map((r) => ({
				seriesId: `coinbase:${r.product}:${r.kind}`,
				obsDate: r.date,
				availableAt: isoUtc(
					DateTime.fromISO(r.date, { zone: "utc" }).plus({
						days: r.kind === "close" ? 1 : 0,
					}),
				),
				value: r.value,
				vintage: "",
				fetchedAt,
			}))
			.sort((a, b) =>
				a.obsDate < b.obsDate ? -1 : a.obsDate > b.obsDate ? 1 : 0,
			);
	}

	async test(): Promise<TestResult> {
		const product = this.products[0];
		if (!product) return { ok: false, detail: "no products configured" };
		try {
			const since = addDays(this.now().toUTC().toFormat("yyyy-MM-dd"), -5);
			const rows = await this.fetch(since);
			return {
				ok: rows.length > 0,
				detail: `${product}: ${rows.length} rows in last 5 days`,
			};
		} catch (e) {
			return { ok: false, detail: e instanceof Error ? e.message : String(e) };
		}
	}
}
