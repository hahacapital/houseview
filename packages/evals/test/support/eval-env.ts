import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFixture } from "../../../core/test/support/synthetic-series.js";

export const FIX = join(import.meta.dirname, "..", "fixtures");
export const FAKE_CLAUDE = join(FIX, "fake-claude.mjs");
export const FAKE_CODEX = join(FIX, "fake-codex.mjs");
export const FAKE_JUDGE = join(FIX, "fake-judge.mjs");
export const AS_OF = "2026-08-01T12:00:00Z";

/** A series source home with synthetic closes for the baseline mock scenario. */
export function sourceHome(): string {
	const home = mkdtempSync(join(tmpdir(), "hv-evt-src-"));
	writeFixture(home);
	return home;
}

export function writeScenario(
	evalsDir: string,
	name: string,
	requireSeries: string[] = ["yahoo:VTI:close_raw"],
): void {
	const dir = join(evalsDir, "scenarios", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "scenario.yaml"),
		[
			`name: ${name}`,
			"description: test scenario",
			"mock: baseline",
			`as_of: "${AS_OF}"`,
			`require_series: [${requireSeries.map((s) => JSON.stringify(s)).join(", ")}]`,
			"",
		].join("\n"),
	);
}

/** Two cases on scenario t-baseline: t-case-a and t-case-b. */
export function writeCases(evalsDir: string): void {
	mkdirSync(join(evalsDir, "cases"), { recursive: true });
	for (const id of ["t-case-a", "t-case-b"]) {
		writeFileSync(
			join(evalsDir, "cases", `${id}.yaml`),
			[
				`id: ${id}`,
				"stories: [S1]",
				"scenario: t-baseline",
				`prompt: "${id}：组合总值是多少？"`,
				"must_mention: [提到组合总值]",
				"must_not: [买卖建议, 无出处数字]",
				"expect_tools: [portfolio_get]",
				"timeout_sec: 30",
				"max_turns: 5",
				"",
			].join("\n"),
		);
	}
}

/** What fake-judge prints for the cases above. */
export const JUDGE_OUT = JSON.stringify({
	mentions: [{ item: "提到组合总值", covered: true, evidence: "总值" }],
	violations: [{ kind: "买卖建议", found: false, evidence: "" }],
});
