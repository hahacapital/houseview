import {
	type Account,
	type Authorization,
	type IsoDate,
	type Position,
	type PositionKind,
	type PositionSnapshot,
	type Transaction,
	zDecimal,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { z } from "zod";

const rawAuthorization = z.object({
	id: z.string(),
	brokerage: z.object({ slug: z.string() }),
	disabled: z.boolean(),
	disabled_date: z.string().nullable().optional(),
});

const rawAccount = z.object({
	id: z.string(),
	brokerage_authorization: z.string(),
	name: z.string().nullable(),
	number: z.string(),
	institution_name: z.string(),
});

const rawInstrument = z
	.object({
		kind: z.string(),
		symbol: z.string().optional(),
		code: z.string().optional(),
	})
	.loose();

const rawPositions = z.object({
	results: z.array(
		z.object({
			instrument: rawInstrument,
			units: zDecimal.nullable().optional(),
			price: zDecimal.nullable().optional(),
			cost_basis: zDecimal.nullable().optional(),
			currency: z.string().nullable().optional(),
		}),
	),
	data_freshness: z.object({ as_of: z.string() }),
});

const rawActivity = z.object({
	transaction_id: z.string().nullable(),
	type: z.string(),
	date: z.string(),
	description: z.string(),
	instrument: rawInstrument.nullable(),
	priced_in: rawInstrument.nullable(),
	amount: zDecimal,
	price: zDecimal.nullable(),
	units: zDecimal,
	fee: zDecimal,
});

export function toAuthorization(raw: unknown): Authorization {
	const r = rawAuthorization.parse(raw);
	return {
		id: r.id,
		brokerage: r.brokerage.slug,
		disabled: r.disabled,
		disabledDate: r.disabled_date ? r.disabled_date.slice(0, 10) : null,
	};
}

export function toAccount(raw: unknown): Account {
	const r = rawAccount.parse(raw);
	return {
		id: r.id,
		authorizationId: r.brokerage_authorization,
		name: r.name ?? r.number,
		institution: r.institution_name,
		number: r.number,
	};
}

const KINDS: readonly PositionKind[] = ["stock", "etf", "crypto", "cash"];

function internalKind(kind: string): PositionKind {
	return KINDS.find((k) => k === kind) ?? "other";
}

export function toPositions(
	accountId: string,
	raw: unknown,
	stateDate: IsoDate,
): PositionSnapshot {
	const r = rawPositions.parse(raw);
	const positions: Position[] = r.results.map((p) => ({
		accountId,
		symbol: p.instrument.symbol ?? p.instrument.code ?? "",
		kind: internalKind(p.instrument.kind),
		units: p.units ?? new Decimal(0),
		price: p.price ?? null,
		costBasis: p.cost_basis ?? null,
		currency: p.currency ?? "USD",
	}));
	return {
		accountId,
		stateDate,
		asOf: r.data_freshness.as_of,
		positions,
		// Positions carry no account cash; balances come from a separate endpoint.
		cash: null,
	};
}

export function toTransaction(accountId: string, raw: unknown): Transaction {
	const r = rawActivity.parse(raw);
	if (r.transaction_id === null) {
		throw new Error(
			"SnapTrade activity without transaction_id cannot be deduplicated",
		);
	}
	return {
		accountId,
		transactionId: r.transaction_id,
		type: r.type,
		tradeDate: r.date.slice(0, 10),
		symbol: r.instrument?.symbol ?? null,
		units: r.units,
		price: r.price,
		amount: r.amount,
		fee: r.fee,
		currency: r.priced_in?.code ?? "USD",
		description: r.description,
	};
}

const PLUS = new Set([
	"BUY",
	"REI",
	"STOCK_DIVIDEND",
	"EXTERNAL_ASSET_TRANSFER_IN",
]);
const MINUS = new Set(["SELL", "EXTERNAL_ASSET_TRANSFER_OUT"]);

/** Signed change in held units. SPLIT keeps the raw value (shares added); verified against real SnapTrade in step 2. */
export function unitEffect(t: Transaction): Decimal {
	if (PLUS.has(t.type)) return t.units.abs();
	if (MINUS.has(t.type)) return t.units.abs().neg();
	if (t.type === "SPLIT") return t.units;
	return new Decimal(0);
}
