import { z } from "zod";

/**
 * One number an unattended answer uses, and where it came from. The
 * provenance checker (core/src/provenance) recomputes it:
 * - `ref`: the value a tool returned under that ref;
 * - `formula` + `inputs`: arithmetic over the inputs' values, `$1` being
 *   `inputs[0]`; when a formula is given it is checked instead of `ref`;
 * - a `news:` ref: the number must appear in that item's title or summary.
 * `value` is the number as written in the text, e.g. "4.2", "1,234.50",
 * "-3.1%", "945亿"; its decimal places set the check tolerance.
 * `unit: "pct"` means the source value is a fraction (0.042) written as a
 * percentage (4.2); "abs" compares as is; omitted, a value written with "%"
 * may match either way.
 */
export const zNumberUse = z.object({
	value: z.string().min(1).max(40),
	ref: z.string().min(1).max(500).optional(),
	formula: z.string().min(1).max(200).optional(),
	inputs: z.array(z.string().min(1).max(500)).max(10).optional(),
	unit: z.enum(["pct", "abs"]).optional(),
});
export type NumberUse = z.output<typeof zNumberUse>;

/** A statement in an unattended answer and every number it uses. */
export const zClaim = z.object({
	text: z.string().min(1).max(2000),
	numbers: z.array(zNumberUse).max(50),
});
export type Claim = z.output<typeof zClaim>;

/** The structured output of a scheduled brief or an event wake. */
export const zBriefOutput = z.object({
	headline: z.string().min(1).max(200),
	items: z
		.array(
			z.object({
				title: z.string().min(1).max(200),
				body: z.string().max(4000),
				importance: z.number().int().min(1).max(5),
				claims: z.array(zClaim).max(30),
			}),
		)
		.max(20),
	skipped_alerts_note: z.string().max(500).optional(),
});
export type BriefOutput = z.output<typeof zBriefOutput>;
