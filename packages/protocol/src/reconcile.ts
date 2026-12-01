import { z } from "zod";
import { zDecimal, zIsoDate, zUtc } from "./decimal.js";

export const zIssue = z.object({
	kind: z.enum([
		"unit_mismatch",
		"missing_cost_basis",
		"connection_disabled",
		"no_baseline",
	]),
	accountId: z.string(),
	symbol: z.string().nullable(),
	expected: zDecimal.nullable(),
	actual: zDecimal.nullable(),
	delta: zDecimal.nullable(),
	hint: z.literal("split_without_activity").nullable(),
});
export type Issue = z.output<typeof zIssue>;

export const zReconcileResult = z.object({
	target: zIsoDate,
	baseline: zIsoDate.nullable(),
	issues: z.array(zIssue),
	checkedAt: zUtc,
});
export type ReconcileResult = z.output<typeof zReconcileResult>;
