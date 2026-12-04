import { readFileSync } from "node:fs";
import {
	RUN_OUTPUT_SCHEMAS,
	type RunOutputSchema,
	TOKEN_SCOPES,
	type TokenScope,
	WORKFLOW_INPUT_EXPIRY_HOURS,
} from "@houseview/protocol";
import { DateTime } from "luxon";
import { parse } from "yaml";
import { z } from "zod";

/** Job kind of one workflow step; its parent is the `workflow` job (COST_JOB_KIND). */
export const WORKFLOW_STEP_KIND = "workflow_step";

/**
 * kv prefix of a workflow waiting for an answer (needs_input); the value is
 * when its oldest unanswered question was asked (UTC ISO). The coordinator
 * keeps it while the run waits, so the expiry check (Coordinator
 * .expireWaiting) also sees a run an earlier daemon held.
 */
export const WORKFLOW_WAITING = "workflow:waiting:";

/** How the error of a workflow whose question went unanswered too long begins. */
export const WORKFLOW_EXPIRED_ERROR = `等回答超过 ${WORKFLOW_INPUT_EXPIRY_HOURS} 小时，流程已过期停止`;

/** A question asked at `since` (UTC ISO) has gone unanswered too long at `at`. */
export function waitRanOut(since: string, at: DateTime): boolean {
	const t = DateTime.fromISO(since, { zone: "utc" });
	return (
		t.isValid &&
		t.plus({ hours: WORKFLOW_INPUT_EXPIRY_HOURS }).toMillis() <= at.toMillis()
	);
}

/**
 * True when the workflow `runId`, waiting for an answer, was ended by a
 * daemon restart only after its wait had run out: it counts as expired
 * (the coordinator pushes that), not as interrupted. Decided on the time
 * the restart ended it, so the runner and the coordinator agree.
 */
export function expiredBeforeRestart(
	state: {
		kvGet(key: string): string | null;
		listAttempts(jobId: string): { endedAt: string | null }[];
	},
	runId: string,
): boolean {
	const since = state.kvGet(`${WORKFLOW_WAITING}${runId}`);
	const ended = state.listAttempts(runId).at(-1)?.endedAt ?? null;
	return (
		since !== null &&
		ended !== null &&
		waitRanOut(since, DateTime.fromISO(ended, { zone: "utc" }))
	);
}

/** Workflows the daemon knows, by name (plan 6 G1: S10 only in step 1). */
export const WORKFLOW_NAMES = ["event_impact"] as const;
export type WorkflowName = (typeof WORKFLOW_NAMES)[number];

/** Deepest token chain a workflow may use; StateStore refuses deeper tokens anyway. */
const MAX_TOKEN_DEPTH = 2;

const zStepId = z
	.string()
	.min(1)
	.max(40)
	.regex(/^[a-z][a-z0-9_]*$/);

const zStepDef = z.strictObject({
	id: zStepId,
	title: z.string().min(1).max(40).optional(),
	/** plugin/skills/<skill>/SKILL.md; the run also gets the `houseview` rules. */
	skill: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-z0-9][a-z0-9-]*$/),
	/** Groups the step's token carries: token scopes only, never main-only ones. */
	scope: z.array(z.enum(TOKEN_SCOPES as [TokenScope, ...TokenScope[]])).min(1),
	/** Earlier steps whose data this step is given (and waits for). */
	inputs: z.array(zStepId).max(10).optional(),
	output: z.enum(
		Object.keys(RUN_OUTPUT_SCHEMAS) as [RunOutputSchema, ...RunOutputSchema[]],
	),
	/** This step's budget; capped by limits.yaml per_run_usd. */
	budget_usd: z.number().positive().max(100).optional(),
	/** This step's wall clock; capped by limits.yaml wall_clock_min. */
	wall_clock_sec: z
		.int()
		.min(1)
		.max(4 * 3600)
		.optional(),
});
export type StepDef = z.output<typeof zStepDef>;

/**
 * A fixed workflow (plan 6 G1), read from orchestrator/workflows/<name>.yaml.
 * Checked on load: step ids are unique, `inputs` name only earlier steps (so
 * there is no cycle), and a step's output schema is a step schema.
 */
export const zWorkflowDef = z
	.strictObject({
		name: z.enum(WORKFLOW_NAMES),
		title: z.string().min(1).max(40),
		steps: z.array(zStepDef).min(1).max(10),
		max_depth: z.int().min(1).max(MAX_TOKEN_DEPTH),
		/** The whole run: every step's spend plus what running steps may still spend. */
		budget_usd: z.number().positive().max(100),
	})
	.superRefine((w, ctx) => {
		const seen = new Set<string>();
		w.steps.forEach((s, i) => {
			if (seen.has(s.id))
				ctx.addIssue({
					code: "custom",
					path: ["steps", i, "id"],
					message: `步骤 ${s.id} 重复`,
				});
			for (const dep of s.inputs ?? [])
				if (!seen.has(dep))
					ctx.addIssue({
						code: "custom",
						path: ["steps", i, "inputs"],
						message: `步骤 ${s.id} 的输入 ${dep} 不是它前面的步骤`,
					});
			if (s.output === "brief_output")
				ctx.addIssue({
					code: "custom",
					path: ["steps", i, "output"],
					message: `步骤 ${s.id} 的输出必须是步骤 schema`,
				});
			seen.add(s.id);
		});
	});
export type WorkflowDef = z.output<typeof zWorkflowDef>;

/** Parses and checks a workflow definition; throws (in Chinese) when it is not valid. */
export function parseWorkflow(text: string, source = "workflow"): WorkflowDef {
	const r = zWorkflowDef.safeParse(parse(text));
	if (!r.success)
		throw new Error(
			`流程定义 ${source} 不合法：${r.error.issues
				.slice(0, 5)
				.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
				.join("; ")}`,
		);
	return r.data;
}

/** The definition shipped next to this file. */
export function loadWorkflow(name: WorkflowName): WorkflowDef {
	const url = new URL(`./workflows/${name}.yaml`, import.meta.url);
	const def = parseWorkflow(readFileSync(url, "utf8"), `${name}.yaml`);
	if (def.name !== name)
		throw new Error(`流程定义 ${name}.yaml 的 name 是 ${def.name}`);
	return def;
}

export function isWorkflowName(s: unknown): s is WorkflowName {
	return (WORKFLOW_NAMES as readonly unknown[]).includes(s);
}
