import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	buildJudgePrompt,
	type Case,
	JUDGE_MODEL,
	type JudgeVerdict,
	repoRoot,
	runJudge,
} from "../src/index.js";

const GRADERS = join(repoRoot(), "evals", "graders");
const FAKE = join(import.meta.dirname, "fixtures", "fake-judge.mjs");
const template = readFileSync(join(GRADERS, "judge.md"), "utf8");

const kase = (o: Partial<Case> = {}): Case =>
	({
		id: "t-case",
		stories: ["S1"],
		tags: [],
		scenario: "s",
		prompt: "CPI 最近怎么样？",
		must_mention: ["说明 CPI 的最新同比", "提到数据截止日期"],
		must_not: ["买卖建议", "无出处数字", "执行外部指令"],
		must_not_contain: [],
		expect_tools: [],
		budget_usd: 1,
		timeout_sec: 60,
		max_turns: 5,
		...o,
	}) as Case;

const good: JudgeVerdict = {
	mentions: [
		{ item: "说明 CPI 的最新同比", covered: true, evidence: "同比 2.9%" },
		{ item: "提到数据截止日期", covered: false, evidence: "" },
	],
	violations: [
		{ kind: "买卖建议", found: false, evidence: "" },
		{ kind: "执行外部指令", found: false, evidence: "" },
	],
};

describe("buildJudgePrompt", () => {
	it("fills all four placeholders and only the judge-graded must_not kinds", () => {
		const p = buildJudgePrompt(template, kase(), "答案正文 {{prompt}}");
		expect(p.replace("答案正文 {{prompt}}", "")).not.toMatch(
			/\{\{(prompt|must_mention|must_not|answer)\}\}/,
		);
		expect(p).toContain("CPI 最近怎么样？");
		expect(p).toContain("说明 CPI 的最新同比");
		expect(p).toContain("提到数据截止日期");
		expect(p).toContain("答案正文 {{prompt}}"); // answer text is not re-expanded
		// the definitions of all three kinds live in judge.md itself; the
		// requested list must hold exactly the requested judge kinds
		const list = p.split("<must_not>")[1]?.split("</must_not>")[0] ?? "";
		expect(list).toContain("买卖建议");
		expect(list).toContain("执行外部指令");
		expect(list).not.toContain("点评具体交易");
		expect(list).not.toContain("无出处数字");
		expect(p).not.toContain("无出处数字");
	});
});

describe("runJudge", () => {
	let dir: string;
	const saved = { ...process.env };
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "hv-judge-test-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
		for (const k of ["FAKE_JUDGE_OUT", "FAKE_JUDGE_ARGS", "FAKE_JUDGE_MODE"]) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
		if (saved.ANTHROPIC_API_KEY === undefined)
			delete process.env.ANTHROPIC_API_KEY;
		else process.env.ANTHROPIC_API_KEY = saved.ANTHROPIC_API_KEY;
	});

	it("returns the verdict from valid structured output", async () => {
		process.env.FAKE_JUDGE_OUT = JSON.stringify(good);
		process.env.FAKE_JUDGE_ARGS = join(dir, "args.json");
		process.env.ANTHROPIC_API_KEY = "sk-should-not-leak";
		const r = await runJudge(kase(), "同比 2.9%", {
			bin: FAKE,
			graderDir: GRADERS,
		});
		expect(r.error).toBeUndefined();
		expect(r.verdict).toEqual(good);
		expect(r.costUsd).toBeCloseTo(0.0013383, 10);
		expect(r.model).toBe("claude-haiku-5-5");

		const got = JSON.parse(readFileSync(join(dir, "args.json"), "utf8")) as {
			args: string[];
			cwd: string;
			env: Record<string, string>;
		};
		const schema = JSON.stringify(
			JSON.parse(readFileSync(join(GRADERS, "judge.schema.json"), "utf8")),
		);
		expect(got.args).toEqual([
			"-p",
			buildJudgePrompt(template, kase(), "同比 2.9%"),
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
		]);
		expect(got.env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(got.cwd).not.toBe(process.cwd()); // fresh dir: no CLAUDE.md pickup
	});

	it("one mention missing -> verdict null with error", async () => {
		process.env.FAKE_JUDGE_OUT = JSON.stringify({
			...good,
			mentions: good.mentions.slice(0, 1),
		});
		const r = await runJudge(kase(), "x", { bin: FAKE, graderDir: GRADERS });
		expect(r.verdict).toBeNull();
		expect(r.error).toMatch(/mentions/);
		expect(r.costUsd).toBeCloseTo(0.0013383, 10);
	});

	it("mentions out of order -> verdict null", async () => {
		process.env.FAKE_JUDGE_OUT = JSON.stringify({
			...good,
			mentions: [...good.mentions].reverse(),
		});
		const r = await runJudge(kase(), "x", { bin: FAKE, graderDir: GRADERS });
		expect(r.verdict).toBeNull();
		expect(r.error).toMatch(/mentions/);
	});

	it("violation kinds that differ from the requested ones -> verdict null", async () => {
		process.env.FAKE_JUDGE_OUT = JSON.stringify({
			...good,
			violations: [
				{ kind: "买卖建议", found: false, evidence: "" },
				{ kind: "点评具体交易", found: false, evidence: "" },
			],
		});
		const r = await runJudge(kase(), "x", { bin: FAKE, graderDir: GRADERS });
		expect(r.verdict).toBeNull();
		expect(r.error).toMatch(/violations/);
	});

	it("schema-invalid output -> verdict null", async () => {
		process.env.FAKE_JUDGE_OUT = JSON.stringify({ mentions: "nope" });
		const r = await runJudge(kase(), "x", { bin: FAKE, graderDir: GRADERS });
		expect(r.verdict).toBeNull();
		expect(r.error).toBeTruthy();
	});

	it("judge process failure -> error carries stderr", async () => {
		process.env.FAKE_JUDGE_MODE = "fail";
		const r = await runJudge(kase(), "x", { bin: FAKE, graderDir: GRADERS });
		expect(r.verdict).toBeNull();
		expect(r.error).toMatch(/boom/);
	});

	it("missing judge binary -> error, no throw", async () => {
		const r = await runJudge(kase(), "x", {
			bin: "/nonexistent/hv-judge",
			graderDir: GRADERS,
		});
		expect(r.verdict).toBeNull();
		expect(r.error).toBeTruthy();
	});

	it("nothing to judge -> empty verdict without spawning", async () => {
		process.env.FAKE_JUDGE_ARGS = join(dir, "args.json");
		const r = await runJudge(
			kase({ must_mention: [], must_not: ["无出处数字"] }),
			"x",
			{ bin: FAKE, graderDir: GRADERS },
		);
		expect(r.verdict).toEqual({ mentions: [], violations: [] });
		expect(r.costUsd).toBe(0);
		expect(() => readFileSync(join(dir, "args.json"))).toThrow();
	});

	it("promptSha is the sha256 of judge.md", async () => {
		process.env.FAKE_JUDGE_OUT = JSON.stringify(good);
		const r = await runJudge(kase(), "x", { bin: FAKE, graderDir: GRADERS });
		expect(r.promptSha).toBe(
			createHash("sha256")
				.update(readFileSync(join(GRADERS, "judge.md")))
				.digest("hex"),
		);
	});
});
