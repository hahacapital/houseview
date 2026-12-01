import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { zUtc } from "@houseview/protocol";
import { z } from "zod";

export const zRunHeader = z.object({
	type: z.literal("run"),
	runId: z.string(),
	startedAt: zUtc,
	harness: z.enum(["claude", "codex"]),
	harnessVersion: z.string(),
	model: z.string().nullable(),
	judgeModel: z.string().nullable(),
	judgePromptSha: z.string().nullable(),
	gitCommit: z.string(),
	gitDirty: z.boolean(),
	cases: z.array(z.string()),
});
export type RunHeader = z.output<typeof zRunHeader>;

export const zCaseResult = z.object({
	type: z.literal("case"),
	id: z.string(),
	scenario: z.string(),
	snapshotId: z.string(),
	snapshotCommitted: z.boolean(),
	status: z.string(),
	durationMs: z.number(),
	costUsd: z.number().nullable(),
	judgeCostUsd: z.number().nullable(),
	tokens: z.object({
		input: z.number(),
		output: z.number(),
		cachedInput: z.number(),
	}),
	model: z.string().nullable(),
	toolCalls: z.array(z.object({ name: z.string(), isError: z.boolean() })),
	shellCalls: z.number(),
	toolSchemaTokensEst: z.number(),
	scores: z.any() /* CaseScores */,
	judge: z.any().nullable(),
	answer: z.string(),
	error: z.string().optional(),
});
export type CaseResult = z.output<typeof zCaseResult>;

export const zRunEnd = z.object({
	type: z.literal("end"),
	finishedAt: zUtc,
	stopped: z.enum(["done", "interrupted", "max_total_usd"]),
	totalCostUsd: z.number(),
});
export type RunEnd = z.output<typeof zRunEnd>;

/**
 * Writes a run's JSONL file one validated line at a time with appendFileSync,
 * so after a crash the file still holds whole, valid lines. The header line
 * creates the file and refuses to touch an existing one.
 */
export class ResultWriter {
	constructor(readonly file: string) {}

	header(h: RunHeader): void {
		mkdirSync(dirname(this.file), { recursive: true });
		writeFileSync(this.file, line(zRunHeader.parse(h)), { flag: "wx" });
	}

	caseResult(r: CaseResult): void {
		appendFileSync(this.file, line(zCaseResult.parse(r)));
	}

	end(e: RunEnd): void {
		appendFileSync(this.file, line(zRunEnd.parse(e)));
	}
}

const line = (v: unknown): string => `${JSON.stringify(v)}\n`;
