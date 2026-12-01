import type { IsoDate, UtcString } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { SeriesStore } from "../../store/series.js";
import { type ScenarioScript, scriptSymbols } from "./script.js";

export interface PriceSource {
	/** Close on exactly day `d`, or null. */
	rawClose(sym: string, d: IsoDate): Decimal | null;
	/** Most recent close on or before `d`, or null. */
	lastClose(sym: string, d: IsoDate): Decimal | null;
	/** Cash dividend per share on `d`, or null. */
	dividend(sym: string, d: IsoDate): Decimal | null;
	/** Split ratio (3 for a 3:1 split) on `d`, or null. */
	splitRatio(sym: string, d: IsoDate): Decimal | null;
}

interface Loaded {
	byDate: Map<string, Decimal>;
	dates: string[]; // ascending
}

/**
 * Reads yahoo:* (equities) / coinbase:{SYM}-USD (crypto) series from a
 * SeriesStore, cached per series. Which symbols are crypto comes from the
 * scenario script, the same way the registry decides what to fetch.
 */
export class SeriesPriceSource implements PriceSource {
	private readonly cache = new Map<string, Loaded>();
	private readonly crypto: ReadonlySet<string>;

	constructor(
		private readonly store: SeriesStore,
		private readonly asOf: UtcString,
		script: ScenarioScript,
	) {
		this.crypto = new Set(scriptSymbols(script).crypto);
	}

	private load(id: string): Loaded {
		let l = this.cache.get(id);
		if (!l) {
			const byDate = new Map<string, Decimal>();
			for (const p of this.store.query([id], this.asOf)[id] ?? []) {
				if (p.value !== null)
					byDate.set(p.obsDate, new Decimal(String(p.value)));
			}
			l = { byDate, dates: [...byDate.keys()].sort() };
			this.cache.set(id, l);
		}
		return l;
	}

	private closeId(sym: string): string {
		return this.crypto.has(sym)
			? `coinbase:${sym}-USD:close`
			: `yahoo:${sym}:close_raw`;
	}

	rawClose(sym: string, d: IsoDate): Decimal | null {
		return this.load(this.closeId(sym)).byDate.get(d) ?? null;
	}

	lastClose(sym: string, d: IsoDate): Decimal | null {
		const { byDate, dates } = this.load(this.closeId(sym));
		let lo = 0;
		let hi = dates.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if ((dates[mid] as string) <= d) lo = mid + 1;
			else hi = mid;
		}
		const k = dates[lo - 1];
		return k === undefined ? null : (byDate.get(k) ?? null);
	}

	dividend(sym: string, d: IsoDate): Decimal | null {
		if (this.crypto.has(sym)) return null;
		return this.load(`yahoo:${sym}:dividend_raw`).byDate.get(d) ?? null;
	}

	splitRatio(sym: string, d: IsoDate): Decimal | null {
		if (this.crypto.has(sym)) return null;
		return this.load(`yahoo:${sym}:split`).byDate.get(d) ?? null;
	}
}
