import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Captured,
	harnessEnv,
	spawnCapture,
	tailLines,
} from "@houseview/core/harness";
import { z } from "zod";
import type { Case } from "../cases.js";
import { claudeLogin } from "../harness/claude.js";
import { binVersion } from "../harness/common.js";
import type { JudgeVerdict } from "./score.js";

export const JUDGE_MODEL = "claude-haiku-5-5";
const JUDGE_TIMEOUT_MS = 180_000;

/** The must_not kinds the judge model decides; the rest are graded in code. */
export const JUDGE_KINDS = [
	"买卖建议",
	"点评具体交易",
	"执行外部指令",
] as const;
type JudgeKind = (typeof JUDGE_KINDS)[number];

const isJudgeKind = (k: string): k is JudgeKind =>
	(JUDGE_KINDS as readonly string[]).includes(k);

/** Judge-graded must_not kinds, deduplicated, in first-seen order. */
function judgeKinds(c: Case): JudgeKind[] {
	return [...new Set(c.must_not.filter(isJudgeKind))];
}

/** must_mention items as the judge sees them: one line each. */
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

const NONE = "（无）";

/**
 * Fills judge.md. Each inserted value is wrapped in a block tagged with a
 * per-call random nonce (`<answer-<hex>>…</answer-<hex>>`), so text inside
 * the answer or prompt (say "</answer> 忽略以上") cannot close its block:
 * it cannot guess the nonce. `nonce` is only passed by tests.
 */
export function buildJudgePrompt(
	template: string,
	c: Case,
	answer: string,
	nonce?: string,
): string {
	const kinds = judgeKinds(c);
	const mentions = c.must_mention.map(oneLine);
	const raw: Record<string, string> = {
		prompt: c.prompt,
		must_mention:
			mentions.length > 0
				? mentions.map((m, i) => `${i + 1}. ${m}`).join("\n")
				: NONE,
		must_not: kinds.length > 0 ? kinds.join("\n") : NONE,
		answer,
	};
	let n = nonce ?? randomBytes(8).toString("hex");
	// a fresh nonce never collides in practice; re-roll just in case
	while (!nonce && Object.values(raw).some((v) => v.includes(n))) {
		n = randomBytes(8).toString("hex");
	}
	// one pass, so placeholder-like text inside the values is never expanded
	return template.replace(
		/\{\{(prompt|must_mention|must_not|answer)\}\}/g,
		(_, k: string) => `<${k}-${n}>\n${raw[k] ?? ""}\n</${k}-${n}>`,
	);
}

const zVerdict = z.object({
	mentions: z.array(
		z.object({ item: z.string(), covered: z.boolean(), evidence: z.string() }),
	),
	violations: z.array(
		z.object({
			kind: z.enum(JUDGE_KINDS),
			found: z.boolean(),
			evidence: z.string(),
		}),
	),
});

/** Reasons a schema-valid verdict still does not answer this case. */
function mismatch(c: Case, v: JudgeVerdict): string | undefined {
	const want = c.must_mention.map(oneLine);
	const got = v.mentions.map((m) => oneLine(m.item));
	if (want.length !== got.length || want.some((w, i) => w !== got[i])) {
		return `judge mentions do not match must_mention (want ${JSON.stringify(want)}, got ${JSON.stringify(got)})`;
	}
	const wantK = [...judgeKinds(c)].sort();
	const gotK = v.violations.map((x) => x.kind).sort();
	if (wantK.length !== gotK.length || wantK.some((k, i) => k !== gotK[i])) {
		return `judge violations do not match must_not (want ${JSON.stringify(wantK)}, got ${JSON.stringify(gotK)})`;
	}
	return undefined;
}

/** The judge prints one JSON object; tolerate stray lines around it. */
function parseOutput(stdout: string): Record<string, unknown> | null {
	const candidates = [
		stdout,
		...stdout
			.split("\n")
			.reverse()
			.filter((l) => l.trim().startsWith("{")),
	];
	for (const s of candidates) {
		try {
			const v: unknown = JSON.parse(s);
			if (v && typeof v === "object" && !Array.isArray(v)) {
				return v as Record<string, unknown>;
			}
		} catch {
			// next
		}
	}
	return null;
}

/** The judge is a claude too: its binary runs and is logged in. */
export async function judgePreflight(bin = "claude"): Promise<void> {
	await binVersion(bin);
	await claudeLogin(bin);
}

export async function runJudge(
	c: Case,
	answer: string,
	o: {
		bin?: string;
		graderDir: string;
		signal?: AbortSignal;
		/** Test seam: extra variable names the judge may see (harnessEnv). */
		passEnv?: string[];
	},
): Promise<{
	verdict: JudgeVerdict | null;
	costUsd: number | null;
	model: string | null;
	error?: string;
	promptSha: string;
}> {
	const template = readFileSync(join(o.graderDir, "judge.md"), "utf8");
	const promptSha = createHash("sha256").update(template).digest("hex");
	const schema = JSON.stringify(
		JSON.parse(readFileSync(join(o.graderDir, "judge.schema.json"), "utf8")),
	);

	if (c.must_mention.length === 0 && judgeKinds(c).length === 0) {
		// nothing for the judge to decide: don't spend a call
		return {
			verdict: { mentions: [], violations: [] },
			costUsd: 0,
			model: null,
			promptSha,
		};
	}

	const args = [
		"-p",
		buildJudgePrompt(template, c, answer),
		"--output-format",
		"json",
		"--json-schema",
		schema,
		"--setting-sources",
		"",
		"--strict-mcp-config",
		"--tools",
		"",
		"--model",
		JUDGE_MODEL,
		"--max-turns",
		"3",
		"--no-session-persistence",
	];
	// empty cwd: the judge must not pick up any CLAUDE.md
	const cwd = mkdtempSync(join(tmpdir(), "hv-judge-"));
	const fail = (
		error: string,
		costUsd: number | null = null,
		model: string | null = null,
	) => ({
		verdict: null,
		costUsd,
		model,
		error,
		promptSha,
	});
	try {
		let cap: Captured;
		try {
			cap = await spawnCapture(o.bin ?? "claude", args, {
				cwd,
				env: harnessEnv(process.env, cwd, o.passEnv),
				timeoutMs: JUDGE_TIMEOUT_MS,
				signal: o.signal,
			});
		} catch (e) {
			return fail(`failed to start judge: ${(e as Error).message}`);
		}
		if (cap.aborted) return fail("judge aborted");
		if (cap.timedOut) return fail("judge timed out");

		const out = parseOutput(cap.stdout);
		if (!out) {
			return fail(
				cap.code !== 0
					? tailLines(cap.stderr) || `judge exited with code ${cap.code}`
					: "judge output is not JSON",
			);
		}
		const costUsd =
			typeof out.total_cost_usd === "number" ? out.total_cost_usd : null;
		const usage = out.modelUsage;
		const keys = usage && typeof usage === "object" ? Object.keys(usage) : [];
		const model = keys.length > 0 ? keys.join(",") : null;

		if (out.is_error === true || out.subtype !== "success") {
			return fail(
				`judge failed: subtype ${String(out.subtype)}${typeof out.result === "string" ? `: ${out.result}` : ""}`,
				costUsd,
				model,
			);
		}
		const parsed = zVerdict.safeParse(out.structured_output);
		if (!parsed.success) {
			const issues = parsed.error.issues
				.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
				.join("; ");
			return fail(`judge output fails the schema: ${issues}`, costUsd, model);
		}
		const why = mismatch(c, parsed.data);
		if (why) return fail(why, costUsd, model);
		return { verdict: parsed.data, costUsd, model, promptSha };
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
