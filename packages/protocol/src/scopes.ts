import { z } from "zod";

export const zScope = z.enum([
	"portfolio",
	"series",
	"news",
	"calendar",
	"backtest",
]);
export type Scope = z.infer<typeof zScope>;

export function isSubset(
	child: readonly Scope[],
	parent: readonly Scope[],
): boolean {
	return child.every((s) => parent.includes(s));
}
