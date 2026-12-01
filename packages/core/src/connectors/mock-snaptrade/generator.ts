import { createHash } from "node:crypto";
import type { IsoDate } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { choice, rngFor } from "../../rng.js";
import { addDays } from "../../time.js";
import type { PriceSource } from "./prices.js";
import type { AccountScript, ScenarioScript } from "./script.js";

export const HV_NS = "6f1c2a52-6b1e-4d0e-9a51-2a7a4f3b9c10";

/** RFC 4122 UUID v5 (SHA-1, namespaced). */
export function uuidv5(name: string, ns: string = HV_NS): string {
	const h = createHash("sha1")
		.update(Buffer.from(ns.replace(/-/g, ""), "hex"))
		.update(name)
		.digest();
	h[6] = ((h[6] as number) & 0x0f) | 0x50;
	h[8] = ((h[8] as number) & 0x3f) | 0x80;
	const x = h.subarray(0, 16).toString("hex");
	return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** Id of an authorization (`kind` "auth") or account (`kind` "account"). */
export function mockId(
	script: ScenarioScript,
	key: string,
	kind: "auth" | "account",
): string {
	return uuidv5(`${script.name}:${key}:${kind}`);
}

export type MockEventType =
	| "BUY"
	| "SELL"
	| "DIVIDEND"
	| "CONTRIBUTION"
	| "SPLIT";

/**
 * Sign conventions: `units` is signed (BUY +, SELL -, SPLIT = extra units
 * added); `amount` is the signed cash effect before fees (BUY -, SELL +,
 * DIVIDEND/CONTRIBUTION +, SPLIT 0); `fee` is a non-negative cash cost.
 * Cash change of an event = amount - fee.
 */
export interface MockEvent {
	readonly accountKey: string;
	readonly transactionId: string;
	readonly type: MockEventType;
	readonly tradeDate: IsoDate;
	readonly symbol: string | null;
	readonly units: Decimal;
	readonly price: Decimal | null;
	readonly amount: Decimal;
	readonly fee: Decimal;
}

export interface Holding {
	units: Decimal;
	totalCost: Decimal;
}

export interface ScenarioState {
	script: ScenarioScript;
	events: MockEvent[];
	holdings(accountKey: string, d: IsoDate): Map<string, Holding>;
	cash(accountKey: string, d: IsoDate): Decimal;
}

const ZERO = new Decimal(0);

interface Book {
	holdings: Map<string, Holding>;
	cash: Decimal;
}

function apply(book: Book, e: MockEvent): void {
	book.cash = book.cash.plus(e.amount).minus(e.fee);
	if (e.symbol === null) return;
	const h = book.holdings.get(e.symbol) ?? { units: ZERO, totalCost: ZERO };
	if (e.type === "BUY") {
		h.units = h.units.plus(e.units);
		h.totalCost = h.totalCost.plus(e.units.times(e.price ?? ZERO));
	} else if (e.type === "SELL") {
		// average-cost: cost leaves in proportion to units sold (e.units < 0)
		const left = h.units.plus(e.units);
		h.totalCost = h.units.isZero()
			? ZERO
			: h.totalCost.times(left).dividedBy(h.units);
		h.units = left;
	} else if (e.type === "SPLIT") {
		h.units = h.units.plus(e.units); // total cost unchanged
	} else {
		return;
	}
	if (h.units.isZero()) book.holdings.delete(e.symbol);
	else book.holdings.set(e.symbol, h);
}

function quantize(x: Decimal, a: AccountScript): Decimal {
	const dp = a.assetKind === "crypto" ? 8 : a.fractional ? 4 : 0;
	return x.toDecimalPlaces(dp, Decimal.ROUND_DOWN);
}

export function generate(
	script: ScenarioScript,
	prices: PriceSource,
	through: IsoDate,
): ScenarioState {
	const events: MockEvent[] = [];
	const books = new Map<string, Book>();
	const seqs = new Map<string, number>(); // `${key}:${date}` -> next seq

	const emit = (
		a: AccountScript,
		type: MockEventType,
		tradeDate: IsoDate,
		f: Partial<
			Pick<MockEvent, "symbol" | "units" | "price" | "amount" | "fee">
		>,
	): void => {
		const sk = `${a.key}:${tradeDate}`;
		const seq = seqs.get(sk) ?? 0;
		seqs.set(sk, seq + 1);
		const e: MockEvent = {
			accountKey: a.key,
			transactionId: uuidv5(`${script.name}:${a.key}:${tradeDate}:${seq}`),
			type,
			tradeDate,
			symbol: f.symbol ?? null,
			units: f.units ?? ZERO,
			price: f.price ?? null,
			amount: f.amount ?? ZERO,
			fee: f.fee ?? ZERO,
		};
		events.push(e);
		apply(books.get(a.key) as Book, e);
	};

	// Opening state. The CONTRIBUTION of initialCash is on startDate, and the
	// initial BUY events (price = costPerUnit) describe holdings that already
	// existed: they carry amount 0 and do NOT reduce cash, so cash starts at
	// exactly initialCash and holdings start at the listed positions.
	const lastContribMonth = new Map<string, string>();
	for (const a of script.accounts) {
		books.set(a.key, { holdings: new Map(), cash: ZERO });
		emit(a, "CONTRIBUTION", script.startDate, { amount: a.initialCash });
		for (const p of a.initialPositions) {
			emit(a, "BUY", script.startDate, {
				symbol: p.symbol,
				units: p.units,
				price: p.costPerUnit,
			});
		}
		// The start month's deposit is the initial cash; monthly deposits begin
		// the following month.
		lastContribMonth.set(a.key, script.startDate.slice(0, 7));
	}

	for (let d = addDays(script.startDate, 1); d <= through; d = addDays(d, 1)) {
		for (const a of script.accounts) {
			const book = books.get(a.key) as Book;
			const r = rngFor(`${script.seed}:${a.key}:${d}`);
			const priced = a.universe.filter((s) => prices.rawClose(s, d) !== null);
			if (priced.length === 0) continue;

			const mc = a.monthlyContribution;
			const month = d.slice(0, 7);
			if (
				mc &&
				lastContribMonth.get(a.key) !== month &&
				Number(d.slice(8)) >= mc.day
			) {
				lastContribMonth.set(a.key, month);
				emit(a, "CONTRIBUTION", d, { amount: mc.amount });
			}

			for (const sym of [...book.holdings.keys()].sort()) {
				const held = book.holdings.get(sym);
				if (!held) continue;
				const ratio = prices.splitRatio(sym, d);
				if (ratio) {
					emit(a, "SPLIT", d, {
						symbol: sym,
						units: held.units.times(ratio.minus(1)),
						price: ZERO,
					});
				}
				const div = prices.dividend(sym, d);
				if (div) {
					const cur = book.holdings.get(sym) as Holding;
					emit(a, "DIVIDEND", d, {
						symbol: sym,
						amount: cur.units.times(div),
					});
				}
			}

			if (r() < a.tradeProb) {
				const sym = choice(r, priced);
				const price = prices.rawClose(sym, d) as Decimal;
				const held = book.holdings.get(sym);
				const minCash = a.fractional ? new Decimal(1) : price;
				const buy =
					book.cash.greaterThanOrEqualTo(minCash) && (!held || r() < 0.6);
				if (buy) {
					const spend = book.cash.times(
						new Decimal(0.05).plus(new Decimal(0.15).times(new Decimal(r()))),
					);
					const units = quantize(spend.dividedBy(price), a);
					if (units.greaterThan(0)) {
						const amount = units.times(price);
						emit(a, "BUY", d, {
							symbol: sym,
							units,
							price,
							amount: amount.negated(),
							fee: a.fee.perTrade.plus(a.fee.pct.times(amount)),
						});
					}
				} else if (held) {
					const units = quantize(
						held.units.times(
							new Decimal(0.1).plus(new Decimal(0.4).times(new Decimal(r()))),
						),
						a,
					);
					if (units.greaterThan(0)) {
						const amount = units.times(price);
						emit(a, "SELL", d, {
							symbol: sym,
							units: units.negated(),
							price,
							amount,
							fee: a.fee.perTrade.plus(a.fee.pct.times(amount)),
						});
					}
				}
			}
		}
	}

	const replay = (key: string, d: IsoDate): Book => {
		const book: Book = { holdings: new Map(), cash: ZERO };
		for (const e of events) {
			if (e.accountKey === key && e.tradeDate <= d) apply(book, e);
		}
		return book;
	};

	return {
		script,
		events,
		holdings: (key, d) => replay(key, d).holdings,
		cash: (key, d) => replay(key, d).cash,
	};
}
