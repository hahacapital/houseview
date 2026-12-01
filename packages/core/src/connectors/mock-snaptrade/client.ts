import { decimalString, type IsoDate } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import {
	addDays,
	atEt,
	type Clock,
	etDate,
	isoUtc,
	stateDate,
} from "../../time.js";
import type { SnapTradeClient } from "../brokerage/client.js";
import type { ScenarioState } from "./generator.js";
import { type MockEvent, mockId, uuidv5 } from "./generator.js";
import type { PriceSource } from "./prices.js";
import type { AccountScript, Fault } from "./script.js";

const USD = {
	id: "87b24961-b51e-4db8-9226-f198f6518a89",
	code: "USD",
	name: "US Dollar",
};

type Json = Record<string, unknown>;

const inWindow = (f: Fault, d: IsoDate): boolean =>
	d >= f.start && (f.end === undefined || d <= f.end);

/**
 * Deterministic stand-in for SnapTrade. The simulated "now" comes from the
 * injected clock; every response is a pure function of (state, prices, now).
 */
export class MockSnapTradeClient implements SnapTradeClient {
	constructor(
		private readonly state: ScenarioState,
		private readonly prices: PriceSource,
		private readonly now: Clock,
		private readonly opts: { maxPageSize?: number } = {},
	) {}

	private account(accountId: string): AccountScript {
		const a = this.state.script.accounts.find(
			(x) => mockId(this.state.script, x.key, "account") === accountId,
		);
		if (!a) throw new Error(`unknown account: ${accountId}`);
		return a;
	}

	private faults(a: AccountScript, kind: Fault["kind"], d: IsoDate): Fault[] {
		return this.state.script.faults.filter(
			(f) => f.account === a.key && f.kind === kind && inWindow(f, d),
		);
	}

	/** The auth_disabled fault in force today, if any. */
	private disabled(a: AccountScript): Fault | undefined {
		return this.faults(a, "auth_disabled", stateDate(this.now()))[0];
	}

	private kindOf(a: AccountScript, sym: string): "stock" | "etf" | "crypto" {
		for (const acc of [a, ...this.state.script.accounts]) {
			const p = acc.initialPositions.find((x) => x.symbol === sym);
			if (p) return p.kind;
		}
		const k = this.state.script.kinds?.[sym];
		if (k) return k;
		return a.assetKind === "crypto" ? "crypto" : "stock";
	}

	private instrument(a: AccountScript, sym: string): Json {
		return {
			kind: this.kindOf(a, sym),
			id: uuidv5(`${this.state.script.name}:instrument:${sym}`),
			symbol: sym,
			raw_symbol: sym,
		};
	}

	/** Day whose closing state holdings reflect (frozen while auth is disabled). */
	private holdingsDate(a: AccountScript): IsoDate {
		const f = this.disabled(a);
		return f ? addDays(f.start, -1) : stateDate(this.now());
	}

	/** Holdings after fault injection: units plus per-unit cost (null = unknown). */
	private effective(
		a: AccountScript,
	): Map<string, { units: Decimal; costPerUnit: Decimal | null }> {
		const sd = stateDate(this.now());
		const h = new Map<string, { units: Decimal; costPerUnit: Decimal | null }>(
			[...this.state.holdings(a.key, this.holdingsDate(a))].map(([k, v]) => [
				k,
				{
					units: v.units,
					costPerUnit: v.units.isZero() ? null : v.totalCost.dividedBy(v.units),
				},
			]),
		);
		for (const f of this.faults(a, "position_mismatch", sd)) {
			if (f.symbol === undefined || f.delta === undefined) continue;
			const cur = h.get(f.symbol);
			const units = (cur?.units ?? new Decimal(0)).plus(f.delta);
			if (units.isZero()) h.delete(f.symbol);
			else h.set(f.symbol, { units, costPerUnit: cur?.costPerUnit ?? null });
		}
		return h;
	}

	private price(sym: string, a: AccountScript): Decimal | null {
		return this.prices.lastClose(sym, this.holdingsDate(a));
	}

	private total(a: AccountScript): number {
		let t = this.state.cash(a.key, this.holdingsDate(a));
		for (const [sym, h] of this.effective(a)) {
			t = t.plus(h.units.times(this.price(sym, a) ?? 0));
		}
		return t.toNumber();
	}

	async listAuthorizations(): Promise<unknown[]> {
		const created = `${this.state.script.startDate}T00:00:00Z`;
		return this.state.script.accounts.map((a) => {
			const f = this.disabled(a);
			return {
				id: mockId(this.state.script, a.key, "auth"),
				created_date: created,
				brokerage: {
					id: uuidv5(`${this.state.script.name}:brokerage:${a.brokerageSlug}`),
					slug: a.brokerageSlug,
					name: a.institution,
					display_name: a.institution,
					enabled: true,
				},
				name: a.name,
				type: "read",
				disabled: f !== undefined,
				disabled_date: f ? `${f.start}T00:00:00Z` : null,
				updated_date: isoUtc(this.now()),
			};
		});
	}

	async listAccounts(): Promise<unknown[]> {
		const created = `${this.state.script.startDate}T00:00:00Z`;
		return this.state.script.accounts.map((a) => ({
			id: mockId(this.state.script, a.key, "account"),
			brokerage_authorization: mockId(this.state.script, a.key, "auth"),
			name: a.name,
			number: `MOCK-${a.key.toUpperCase()}`,
			institution_name: a.institution,
			created_date: created,
			sync_status: {
				transactions: {
					initial_sync_completed: true,
					last_successful_sync: null,
					first_transaction_date: null,
				},
				holdings: {
					initial_sync_completed: true,
					last_successful_sync: null,
					holdings_unavailable: false,
				},
			},
			balance: { total: { amount: this.total(a), currency: USD.code } },
			is_paper: false,
		}));
	}

	async getPositions(accountId: string): Promise<unknown> {
		const a = this.account(accountId);
		const sd = stateDate(this.now());
		const missing = new Set(
			this.faults(a, "missing_cost_basis", sd).map((f) => f.symbol),
		);
		const results = [...this.effective(a)]
			.sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
			.map(([sym, h]) => {
				const price = this.price(sym, a);
				return {
					instrument: this.instrument(a, sym),
					units: decimalString(h.units),
					price: price === null ? null : decimalString(price),
					cost_basis:
						missing.has(sym) || h.costPerUnit === null
							? null
							: decimalString(h.costPerUnit.toDecimalPlaces(8)),
					currency: USD.code,
				};
			});
		const frozen = this.disabled(a);
		const asOf = frozen
			? isoUtc(atEt(addDays(frozen.start, -1), "16:00"))
			: isoUtc(this.now());
		return { results, data_freshness: { as_of: asOf } };
	}

	async getBalances(accountId: string): Promise<unknown[]> {
		const a = this.account(accountId);
		const cash = this.state.cash(a.key, this.holdingsDate(a)).toNumber();
		return [{ currency: USD, cash, buying_power: cash }];
	}

	private activity(a: AccountScript, e: MockEvent): Json {
		const sym = e.symbol;
		// Trades are reported unsigned (the type carries the direction); a
		// SPLIT keeps its sign, so a reverse split removes units.
		const units = decimalString(
			e.type === "BUY" || e.type === "SELL" ? e.units.abs() : e.units,
		);
		return {
			transaction_id: e.transactionId,
			type: e.type,
			date: `${e.tradeDate}T00:00:00Z`,
			description: sym ? `${e.type} ${units} ${sym}` : e.type,
			instrument: sym === null ? null : this.instrument(a, sym),
			priced_in: { kind: "cash", code: USD.code },
			amount: decimalString(e.amount),
			price: e.price === null ? null : decimalString(e.price),
			units,
			fee: decimalString(e.fee),
			fx_rate: null,
		};
	}

	async getTransactions(
		accountId: string,
		q: {
			startDate?: IsoDate;
			endDate?: IsoDate;
			offset?: number;
			limit?: number;
		} = {},
	): Promise<unknown> {
		const a = this.account(accountId);
		let cutoff = addDays(etDate(this.now()), -1);
		const f = this.disabled(a);
		if (f) {
			const frozen = addDays(f.start, -1);
			if (frozen < cutoff) cutoff = frozen;
		}
		// newest first, as SnapTrade returns them (stable within a day)
		const all = this.state.events
			.filter(
				(e) =>
					e.accountKey === a.key &&
					e.tradeDate <= cutoff &&
					(q.startDate === undefined || e.tradeDate >= q.startDate) &&
					(q.endDate === undefined || e.tradeDate <= q.endDate),
			)
			.sort((x, y) =>
				x.tradeDate > y.tradeDate ? -1 : x.tradeDate < y.tradeDate ? 1 : 0,
			);
		const offset = q.offset ?? 0;
		const limit = Math.min(q.limit ?? 1000, this.opts.maxPageSize ?? Infinity);
		return {
			data: all.slice(offset, offset + limit).map((e) => this.activity(a, e)),
			pagination: { offset, limit, total: all.length },
		};
	}
}
