import { Decimal } from "decimal.js";
import { z } from "zod";

/** Decimal string in, `Decimal` out. JS numbers are rejected on purpose. */
export const zDecimal = z
	.string()
	.regex(/^-?\d+(\.\d+)?$/, "expected a decimal string")
	.transform((s) => new Decimal(s));

/** `YYYY-MM-DD` */
export const zIsoDate = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

/** `YYYY-MM-DDTHH:MM:SSZ` */
export const zUtc = z
	.string()
	.regex(
		/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
		"expected YYYY-MM-DDTHH:MM:SSZ",
	);

export type IsoDate = string;
export type UtcString = string;

/** Plain-notation, full-precision string (never exponent form). Use for every Decimal -> JSON/string. */
export function decimalString(d: Decimal): string {
	return d.toFixed();
}
