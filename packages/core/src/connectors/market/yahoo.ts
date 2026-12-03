import type {
	IsoDate,
	Observation,
	SeriesMeta,
	UtcString,
} from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import { atEt, type Clock, ET, isoUtc } from "../../time.js";
import { type Connector, PartialFetchError, type TestResult } from "../base.js";
import { getJson } from "../http.js";

const zNums = z.array(z.number().nullable());
const zErr = z.object({
	chart: z.object({
		result: z.unknown().optional(),
		error: z
			.object({
				code: z.string().optional(),
				description: z.string().optional(),
			})
			.nullish(),
	}),
});
const zChart = z.object({
	chart: z.object({
		result: z
			.array(
				z.object({
					timestamp: z.array(z.number()).default([]),
					indicators: z.object({
						quote: z.array(
							z.object({
								open: zNums.default([]),
								close: zNums.default([]),
							}),
						),
					}),
					events: z
						.object({
							splits: z
								.record(
									z.string(),
									z.object({
										date: z.number().optional(),
										numerator: z.number(),
										denominator: z.number(),
									}),
								)
								.default({}),
							dividends: z
								.record(
									z.string(),
									z.object({ date: z.number().optional(), amount: z.number() }),
								)
								.default({}),
						})
						.default({ splits: {}, dividends: {} }),
				}),
			)
			.min(1),
	}),
});

type Kind = "open_raw" | "close_raw" | "split" | "dividend_raw";
interface Row {
	symbol: string;
	kind: Kind;
	date: IsoDate;
	value: number;
}

const KINDS: { kind: Kind; name: string; unit: string; freq: "D" | "E" }[] = [
	{ kind: "open_raw", name: "open (unadjusted)", unit: "USD", freq: "D" },
	{ kind: "close_raw", name: "close (unadjusted)", unit: "USD", freq: "D" },
	{ kind: "split", name: "split ratio", unit: "ratio", freq: "E" },
	{
		kind: "dividend_raw",
		name: "dividend per share (unadjusted)",
		unit: "USD",
		freq: "E",
	},
];

const round6 = (x: number): number => Math.round(x * 1e6) / 1e6;
const etDay = (epoch: number): IsoDate =>
	DateTime.fromSeconds(epoch, { zone: ET }).toFormat("yyyy-MM-dd");

export class YahooDaily implements Connector {
	readonly id = "yahoo";

	constructor(
		private readonly symbols: string[],
		private readonly now: Clock,
	) {}

	series(): SeriesMeta[] {
		return this.symbols.flatMap((sym) =>
			KINDS.map((k) => ({
				id: `yahoo:${sym}:${k.kind}`,
				name: `${sym} ${k.name}`,
				source: "yahoo",
				unit: k.unit,
				freq: k.freq,
				connectorHash: "",
				license: "",
			})),
		);
	}

	private url(sym: string, since: IsoDate): string {
		const p1 = Math.floor(atEt(since, "00:00").toSeconds());
		const p2 = Math.ceil(this.now().toSeconds());
		return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${p1}&period2=${p2}&interval=1d&events=div,split`;
	}

	/**
	 * Fetches every symbol; a failing symbol does not lose the others. If any
	 * failed, throws a PartialFetchError carrying the good symbols' rows.
	 */
	async fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]> {
		const out: Row[] = [];
		const failures: string[] = [];
		for (const sym of this.symbols) {
			try {
				out.push(...(await this.fetchSymbol(sym, since, until)));
			} catch (e) {
				const why = e instanceof Error ? e.message : String(e);
				failures.push(`Yahoo error for ${sym}: ${why}`);
			}
		}
		if (failures.length > 0) {
			throw new PartialFetchError(
				`${failures.length} of ${this.symbols.length} symbols failed: ${failures.join("; ")}`,
				out,
			);
		}
		return out;
	}

	private async fetchSymbol(
		sym: string,
		since: IsoDate,
		until: IsoDate | undefined,
	): Promise<Row[]> {
		const out: Row[] = [];
		const body = await getJson(this.url(sym, since));
		const e = zErr.safeParse(body);
		if (e.success && (e.data.chart.error || !e.data.chart.result)) {
			const err = e.data.chart.error;
			throw new Error(
				err
					? `${err.code ?? "unknown"} ${err.description ?? ""}`.trim()
					: "no result",
			);
		}
		const parsed = zChart.parse(body);
		const r = parsed.chart.result[0];
		if (!r) return out;
		const splits = Object.entries(r.events.splits).map(([k, s]) => ({
			date: etDay(s.date ?? Number(k)),
			ratio: s.numerator / s.denominator,
		}));
		// product of split ratios strictly after `d`
		const factor = (d: IsoDate): number =>
			splits.reduce((f, s) => (s.date > d ? f * s.ratio : f), 1);
		const keep = (d: IsoDate): boolean =>
			d >= since && (until === undefined || d <= until);
		const q = r.indicators.quote[0];
		r.timestamp.forEach((ts, i) => {
			const d = etDay(ts);
			if (!keep(d)) return;
			const f = factor(d);
			const open = q?.open[i];
			const close = q?.close[i];
			if (open != null)
				out.push({
					symbol: sym,
					kind: "open_raw",
					date: d,
					value: round6(open * f),
				});
			if (close != null)
				out.push({
					symbol: sym,
					kind: "close_raw",
					date: d,
					value: round6(close * f),
				});
		});
		for (const s of splits) {
			if (keep(s.date))
				out.push({
					symbol: sym,
					kind: "split",
					date: s.date,
					value: round6(s.ratio),
				});
		}
		for (const [k, dv] of Object.entries(r.events.dividends)) {
			const d = etDay(dv.date ?? Number(k));
			if (keep(d))
				out.push({
					symbol: sym,
					kind: "dividend_raw",
					date: d,
					value: round6(dv.amount * factor(d)),
				});
		}
		return out;
	}

	normalize(rows: unknown[], fetchedAt: UtcString): Observation[] {
		return (rows as Row[]).map((r) => ({
			seriesId: `yahoo:${r.symbol}:${r.kind}`,
			obsDate: r.date,
			availableAt: isoUtc(
				atEt(r.date, r.kind === "close_raw" ? "16:00" : "09:30"),
			),
			value: r.value,
			vintage: "",
			fetchedAt,
		}));
	}

	async test(): Promise<TestResult> {
		const sym = this.symbols[0];
		if (!sym) return { ok: false, detail: "no symbols configured" };
		try {
			const since = this.now()
				.minus({ days: 5 })
				.setZone(ET)
				.toFormat("yyyy-MM-dd");
			const rows = await this.fetch(since);
			return {
				ok: rows.length > 0,
				detail: `${sym}: ${rows.length} rows in last 5 days`,
			};
		} catch (e) {
			return { ok: false, detail: e instanceof Error ? e.message : String(e) };
		}
	}
}

const zIntraday = z.object({
	chart: z.object({
		result: z
			.array(
				z.object({
					meta: z
						.object({
							regularMarketPrice: z.number().nullish(),
							regularMarketTime: z.number().nullish(),
						})
						.loose(),
					timestamp: z.array(z.number()).default([]),
					indicators: z.object({
						quote: z.array(z.object({ close: zNums.default([]) })),
					}),
				}),
			)
			.min(1),
	}),
});

/**
 * The latest intraday price (delayed) from the chart API at 15-minute bars
 * (plan 6 E4): the quote's regularMarketPrice, else the last bar's close.
 * `symbol` is Yahoo's (crypto as `BTC-USD`).
 */
export async function fetchIntradayQuote(
	symbol: string,
): Promise<{ symbol: string; price: number; at: UtcString }> {
	const body = await getJson(
		`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=15m&range=1d`,
	);
	const r = zIntraday.parse(body).chart.result[0];
	if (r === undefined) throw new Error(`no intraday quote for ${symbol}`);
	let price = r.meta.regularMarketPrice ?? null;
	let at = r.meta.regularMarketTime ?? null;
	if (price === null || at === null) {
		const closes = r.indicators.quote[0]?.close ?? [];
		for (let i = r.timestamp.length - 1; i >= 0; i--) {
			const c = closes[i];
			if (c != null) {
				price = c;
				at = r.timestamp[i] as number;
				break;
			}
		}
	}
	if (price === null || at === null)
		throw new Error(`no intraday quote for ${symbol}`);
	return {
		symbol,
		price,
		at: isoUtc(DateTime.fromSeconds(at, { zone: "utc" })),
	};
}
