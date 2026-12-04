import { z } from "zod";
import { TOKEN_SCOPES, type TokenScope } from "./scopes.js";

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

/** Output schemas an unattended run may be held to, by the name a RunSpec uses. */
export const RUN_OUTPUT_SCHEMAS = {
	brief_output: zBriefOutput,
} as const;
export type RunOutputSchema = keyof typeof RUN_OUTPUT_SCHEMAS;

export const zHarnessName = z.enum(["claude", "codex"]);

/** A plugin skill directory name (plugin/skills/<name>/SKILL.md). */
const zSkillName = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[a-z0-9][a-z0-9-]*$/);

/**
 * One unattended harness run (plan 6 F2), kept in the job's `spawn` outbox
 * row. `scopes` may only hold token scopes; main-agent groups are refused
 * here and again when the token is issued.
 */
export const zRunSpec = z.strictObject({
	harness: zHarnessName,
	model: z.string().min(1).max(100).optional(),
	skills: z.array(zSkillName).max(10),
	prompt: z.string().min(1).max(20_000),
	scopes: z.array(z.enum(TOKEN_SCOPES as [TokenScope, ...TokenScope[]])).min(1),
	output_schema: z.enum(
		Object.keys(RUN_OUTPUT_SCHEMAS) as [RunOutputSchema, ...RunOutputSchema[]],
	),
	budget_usd: z.number().positive().max(100),
	wall_clock_sec: z
		.int()
		.min(1)
		.max(4 * 3600),
	codex_token_cap: z.int().min(1000).max(100_000_000),
	/** Native session to continue (claude --resume, codex exec resume). */
	resume_session: z.string().min(1).max(200).optional(),
});
export type RunSpec = z.output<typeof zRunSpec>;

export const zRunAttemptMeta = z.object({
	n: z.int().min(1),
	status: z.enum(["running", "succeeded", "failed", "stale"]),
	session_id: z.string().nullable(),
	started_at: z.string(),
	ended_at: z.string().nullable(),
	tokens_in: z.int().min(0).nullable(),
	tokens_out: z.int().min(0).nullable(),
	cost_usd: z.string().nullable(),
	estimated: z.boolean(),
	error: z.string().nullable(),
	/**
	 * The reported cost went past the run's budget (claude's
	 * --max-budget-usd is checked between turns, so a run can overshoot).
	 */
	over_budget: z.boolean().optional(),
	/** The structured output, relative to runs/<job>/, when it passed the schema. */
	output: z.string().nullable().optional(),
});

/** One number (or uncited number in a text) the provenance check did not accept. */
export const zProvenanceFailure = z.object({
	/** Where in the output, in Chinese, e.g. "第 2 条「英伟达财报」". */
	where: z.string(),
	/** core/src/provenance CheckStatus, e.g. "mismatch", "missing_ref". */
	status: z.string(),
	/** The number as the output wrote it. */
	value: z.string().optional(),
	/** The recomputed value. */
	expected: z.string().optional(),
	detail: z.string(),
});
export type ProvenanceFailure = z.output<typeof zProvenanceFailure>;

/**
 * The provenance check of a run (plan 6 H2), in meta.json:
 * - "ok": every number of the delivered output checked out;
 * - "rewriting": attempt `attempt` failed the check, a rewrite on the same
 *   session is running;
 * - "unverified": delivered with "⚠ 有 N 个数字未核实".
 * `failures` are those of the delivered output (attempt `attempt`);
 * `first_failures` those of the first output when it was rewritten.
 */
export const zRunProvenance = z.object({
	status: z.enum(["ok", "rewriting", "unverified"]),
	attempt: z.int().min(1),
	/** Listed numbers checked in that output. */
	checked: z.int().min(0),
	failures: z.array(zProvenanceFailure),
	rewritten: z.boolean(),
	first_failures: z.array(zProvenanceFailure).optional(),
	/** Why the rewrite produced nothing usable (the first output was sent). */
	rewrite_error: z.string().optional(),
});
export type RunProvenance = z.output<typeof zRunProvenance>;

/** runs/<job>/meta.json, rewritten atomically after every attempt. */
export const zRunMeta = z.object({
	job_id: z.string(),
	kind: z.string(),
	trigger: z.string(),
	harness: zHarnessName,
	model: z.string().nullable(),
	skills: z.array(
		z.object({ name: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
	),
	attempts: z.array(zRunAttemptMeta),
	status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
	provenance: zRunProvenance.optional(),
});
export type RunMeta = z.output<typeof zRunMeta>;
