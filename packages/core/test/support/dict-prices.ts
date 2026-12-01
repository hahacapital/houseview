import type { IsoDate } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { PriceSource } from "../../src/connectors/mock-snaptrade/prices.js";

type ByDate = Record<IsoDate, string>;
type BySym = Record<string, ByDate>;

/** In-memory PriceSource built from `{ symbol: { date: "decimal string" } }` maps. */
export class DictPrices implements PriceSource {
	constructor(
		private readonly closes: BySym,
		private readonly dividends: BySym = {},
		private readonly splits: BySym = {},
	) {}

	private static get(m: BySym, sym: string, d: IsoDate): Decimal | null {
		const v = m[sym]?.[d];
		return v === undefined ? null : new Decimal(v);
	}

	rawClose(sym: string, d: IsoDate): Decimal | null {
		return DictPrices.get(this.closes, sym, d);
	}

	lastClose(sym: string, d: IsoDate): Decimal | null {
		const dates = Object.keys(this.closes[sym] ?? {})
			.filter((x) => x <= d)
			.sort();
		const k = dates[dates.length - 1];
		return k === undefined ? null : this.rawClose(sym, k);
	}

	dividend(sym: string, d: IsoDate): Decimal | null {
		return DictPrices.get(this.dividends, sym, d);
	}

	splitRatio(sym: string, d: IsoDate): Decimal | null {
		return DictPrices.get(this.splits, sym, d);
	}
}
