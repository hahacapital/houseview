import { z } from "zod";
import { zDecimal, zIsoDate, zUtc } from "./decimal.js";

export const zAuthorization = z.object({
	id: z.string(),
	brokerage: z.string(),
	disabled: z.boolean(),
	disabledDate: zIsoDate.nullable(),
});
export type Authorization = z.output<typeof zAuthorization>;

export const zAccount = z.object({
	id: z.string(),
	authorizationId: z.string(),
	name: z.string(),
	institution: z.string(),
	number: z.string(),
});
export type Account = z.output<typeof zAccount>;

export const zPositionKind = z.enum([
	"stock",
	"etf",
	"crypto",
	"cash",
	"other",
]);
export type PositionKind = z.output<typeof zPositionKind>;

export const zPosition = z.object({
	accountId: z.string(),
	symbol: z.string(),
	kind: zPositionKind,
	units: zDecimal,
	price: zDecimal.nullable(),
	costBasis: zDecimal.nullable(),
	currency: z.string(),
});
export type Position = z.output<typeof zPosition>;

export const zPositionSnapshot = z.object({
	accountId: z.string(),
	stateDate: zIsoDate,
	asOf: zUtc,
	positions: z.array(zPosition),
	cash: zDecimal.nullable(),
});
export type PositionSnapshot = z.output<typeof zPositionSnapshot>;

export const zTransaction = z.object({
	accountId: z.string(),
	transactionId: z.string(),
	type: z.string(),
	tradeDate: zIsoDate,
	symbol: z.string().nullable(),
	units: zDecimal,
	price: zDecimal.nullable(),
	amount: zDecimal,
	fee: zDecimal,
	currency: z.string(),
	description: z.string(),
});
export type Transaction = z.output<typeof zTransaction>;
