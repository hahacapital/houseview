import { z } from "zod";

export const zScope = z.enum([
	"portfolio",
	"series",
	"news",
	"calendar",
	"backtest",
	"config",
	"vault",
	"connectors",
	"runs",
	"records",
]);
export type Scope = z.infer<typeof zScope>;

/**
 * Tool groups only the token-less main agent may use. They can never be put in
 * a token (token.issue and startAttempt refuse them) and callTool refuses them
 * for any token caller.
 */
export const MAIN_ONLY_SCOPES = [
	"config",
	"vault",
	"connectors",
	"runs",
] as const satisfies readonly Scope[];
export type MainOnlyScope = (typeof MAIN_ONLY_SCOPES)[number];
export type TokenScope = Exclude<Scope, MainOnlyScope>;

export function isMainOnlyScope(s: Scope): s is MainOnlyScope {
	return (MAIN_ONLY_SCOPES as readonly Scope[]).includes(s);
}

/** Groups a token (unattended run, sub-agent) may carry. */
export const TOKEN_SCOPES: readonly TokenScope[] = zScope.options.filter(
	(s): s is TokenScope => !isMainOnlyScope(s),
);

export function isSubset(
	child: readonly Scope[],
	parent: readonly Scope[],
): boolean {
	return child.every((s) => parent.includes(s));
}
