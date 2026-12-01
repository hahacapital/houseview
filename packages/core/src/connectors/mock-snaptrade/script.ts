import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zDecimal, zIsoDate } from "@houseview/protocol";
import { parse } from "yaml";
import { z } from "zod";

export const zAccountKey = z.enum(["ibkr", "robinhood", "coinbase"]);

export const zAccountScript = z.object({
	key: zAccountKey,
	name: z.string(),
	institution: z.string(),
	brokerageSlug: z.string(),
	assetKind: z.enum(["equity", "crypto"]),
	fractional: z.boolean(),
	initialCash: zDecimal,
	initialPositions: z.array(
		z.object({
			symbol: z.string(),
			kind: z.enum(["etf", "stock", "crypto"]),
			units: zDecimal,
			costPerUnit: zDecimal,
		}),
	),
	universe: z.array(z.string()).min(1),
	monthlyContribution: z
		.object({ day: z.number().int().min(1).max(31), amount: zDecimal })
		.optional(),
	tradeProb: z.number().min(0).max(1),
	fee: z.object({ perTrade: zDecimal, pct: zDecimal }),
});

export const zFault = z
	.object({
		kind: z.enum(["position_mismatch", "missing_cost_basis", "auth_disabled"]),
		account: zAccountKey,
		symbol: z.string().optional(),
		start: zIsoDate,
		end: zIsoDate.optional(),
		delta: zDecimal.optional(),
	})
	.superRefine((f, ctx) => {
		const need =
			f.kind === "position_mismatch"
				? (["symbol", "delta"] as const)
				: f.kind === "missing_cost_basis"
					? (["symbol"] as const)
					: [];
		for (const k of need) {
			if (f[k] === undefined) {
				ctx.addIssue({
					code: "custom",
					path: [k],
					message: `${f.kind} requires ${k}`,
				});
			}
		}
	});

export const zScenarioScript = z.object({
	name: z.string(),
	seed: z.number().int(),
	startDate: zIsoDate,
	accounts: z.array(zAccountScript).min(1),
	/** Instrument kind for universe symbols that are not in any initialPositions. */
	kinds: z.record(z.string(), z.enum(["stock", "etf", "crypto"])).optional(),
	faults: z.array(zFault),
});

export type AccountScript = z.infer<typeof zAccountScript>;
export type Fault = z.infer<typeof zFault>;
export type ScenarioScript = z.infer<typeof zScenarioScript>;

export function loadScript(path: string): ScenarioScript {
	return zScenarioScript.parse(parse(readFileSync(path, "utf8")));
}

export type ScenarioName = "baseline" | "split_2024";

export function scenarioPath(name: ScenarioName): string {
	return join(
		dirname(fileURLToPath(import.meta.url)),
		"scenarios",
		`${name}.yaml`,
	);
}
