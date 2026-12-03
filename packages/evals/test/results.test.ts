import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	compareRuns,
	formatComparison,
	formatSummary,
	previousRun,
	readResults,
	runStats,
	zCaseResult,
} from "../src/index.js";

let dir: string;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "hv-res-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const header = (
	runId: string,
	o: {
		harness?: string;
		model?: string | null;
		sha?: string | null;
		judgeModel?: string | null;
	} = {},
) => ({
	type: "run",
	runId,
	startedAt: "2026-08-01T12:00:00Z",
	harness: o.harness ?? "claude",
	harnessVersion: "1",
	model: o.model === undefined ? "m1" : o.model,
	judgeModel: o.judgeModel === undefined ? null : o.judgeModel,
	judgePromptSha: o.sha === undefined ? "sha1" : o.sha,
	gitCommit: "x",
	gitDirty: false,
	cases: [],
});
const kase = (
	id: string,
	score: number,
	pass: boolean,
	o: { snap?: string; model?: string | null; prov?: number | null } = {},
) => ({
	type: "case",
	id,
	scenario: "s",
	snapshotId: o.snap ?? "snap1",
	snapshotCommitted: true,
	status: "ok",
	durationMs: 1,
	costUsd: 0.1,
	judgeCostUsd: null,
	tokens: { input: 1, output: 1, cachedInput: 0 },
	model: o.model === undefined ? "m1" : o.model,
	toolCalls: [],
	shellCalls: 0,
	toolSchemaTokensEst: 100,
	scores: {
		mention: 1,
		tools: 1,
		provenance: o.prov === undefined ? 1 : o.prov,
		grounded: 1,
		score,
		pass,
	},
	judge: null,
	answer: "a",
});
const END = {
	type: "end",
	finishedAt: "2026-08-01T12:10:00Z",
	stopped: "done",
	totalCostUsd: 1,
};
function write(name: string, lines: unknown[]): string {
	mkdirSync(dir, { recursive: true });
	const f = join(dir, name);
	writeFileSync(f, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
	return f;
}

describe("compareRuns", () => {
	it("classifies changes", () => {
		const a = write("20260801T000000Z-claude.jsonl", [
			header("a"),
			kase("up", 0.5, false),
			kase("down", 0.8, true),
			kase("gone", 0.9, true),
			kase("snap", 0.9, true),
			kase("same", 0.9, true),
			END,
		]);
		const b = write("20260802T000000Z-claude.jsonl", [
			header("b", { sha: "sha2" }),
			kase("up", 0.6, true),
			kase("down", 0.6, true),
			kase("new", 0.9, true),
			kase("snap", 0.9, true, { snap: "snap2" }),
			kase("same", 0.95, true),
			END,
		]);
		const c = compareRuns(a, b);
		expect(c.improved.map((r) => r.id)).toEqual(["up"]);
		expect(c.improved[0]).toMatchObject({ passFrom: false, passTo: true });
		expect(c.regressed.map((r) => r.id)).toEqual(["down"]);
		expect(c.added).toEqual(["new"]);
		expect(c.removed).toEqual(["gone"]);
		expect(c.snapshotChanged).toEqual(["snap"]);
		expect(c.judgeChanged).toBe(true);
		// summaries only cover the 4 cases both runs have
		expect(c.summary.a.cases).toBe(4);
		expect(c.summary.b.cases).toBe(4);
		const text = formatComparison(c);
		expect(text).toContain("变好");
		expect(text).toContain("变差");
		expect(text).toContain("汇总只算两边都有的 4 个用例");
	});

	it("summaries over shared ids only; no note when the sets match", () => {
		const a = write("20260803T000000Z-claude.jsonl", [
			header("a"),
			kase("x", 1, true),
			kase("only-a", 0, false),
			END,
		]);
		const b = write("20260804T000000Z-claude.jsonl", [
			header("b"),
			kase("x", 1, true),
			END,
		]);
		const c = compareRuns(a, b);
		expect(c.summary.a).toMatchObject({ cases: 1, passed: 1, meanScore: 1 });
		const same = compareRuns(b, b);
		expect(formatComparison(same)).not.toContain("汇总只算");
	});

	it("judged vs unjudged runs are flagged as not comparable", () => {
		const judged = write("20260805T000000Z-claude.jsonl", [
			header("a", { judgeModel: "claude-haiku-5-5", sha: "s" }),
			kase("x", 1, true),
			END,
		]);
		// files written before the fix carry a sha even with the judge off
		const unjudged = write("20260806T000000Z-claude.jsonl", [
			header("b", { judgeModel: null, sha: "s" }),
			kase("x", 1, true),
			END,
		]);
		expect(compareRuns(judged, unjudged).judgeChanged).toBe(true);
		expect(compareRuns(judged, judged).judgeChanged).toBe(false);
	});
});

describe("previousRun", () => {
	it("skips other harness or model, uses effective model", () => {
		const d = mkdtempSync(join(tmpdir(), "hv-prev-"));
		const w = (name: string, lines: unknown[]) => {
			writeFileSync(
				join(d, name),
				`${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
			);
			return join(d, name);
		};
		w("20260801T000000Z-codex.jsonl", [
			header("1", { harness: "codex", model: null }),
			kase("x", 1, true, { model: "gpt-x" }),
		]);
		w("20260802T000000Z-codex.jsonl", [
			header("2", { harness: "codex", model: null }),
			kase("x", 1, true, { model: "gpt-y" }),
		]);
		w("20260802T000000Z-claude.jsonl", [header("3"), kase("x", 1, true)]);
		const cur = w("20260803T000000Z-codex.jsonl", [
			header("4", { harness: "codex", model: null }),
			kase("x", 1, true, { model: "gpt-x" }),
		]);
		w("20260804T000000Z-codex.jsonl", [
			header("5", { harness: "codex", model: null }),
			kase("x", 1, true, { model: "gpt-x" }),
		]);
		expect(previousRun(d, cur)).toBe(join(d, "20260801T000000Z-codex.jsonl"));
		const first = join(d, "20260801T000000Z-codex.jsonl");
		expect(previousRun(d, first)).toBeNull();
		rmSync(d, { recursive: true, force: true });
	});
});

describe("readResults / stats", () => {
	it("returns end null when the end line is missing", () => {
		const f = write("20260805T000000Z-claude.jsonl", [
			header("a"),
			kase("x", 1, true),
		]);
		const r = readResults(f);
		expect(r.end).toBeNull();
		expect(r.cases).toHaveLength(1);
	});
	it("averages provenance over non-null only", () => {
		const cases = [
			kase("a", 1, true, { prov: 0.5 }),
			kase("b", 0, false, { prov: null }),
		].map((c) => zCaseResult.parse(c));

		const s = runStats(cases);
		expect(s.meanProvenance).toBe(0.5);
		expect(s.passed).toBe(1);
		expect(formatSummary(s)).toContain("及格");
	});
});

describe("R12 fixes", () => {
	const pair = (a: ReturnType<typeof kase>[], b: ReturnType<typeof kase>[]) =>
		compareRuns(
			write("20260810T000000Z-claude.jsonl", [header("a"), ...a, END]),
			write("20260811T000000Z-claude.jsonl", [header("b"), ...b, END]),
		);
	it("pass true->false with score up is regressed only", () => {
		const c = pair([kase("x", 0.5, true)], [kase("x", 0.7, false)]);
		expect(c.regressed.map((r) => r.id)).toEqual(["x"]);
		expect(c.improved).toEqual([]);
	});
	it("pass false->true with score down is improved only", () => {
		const c = pair([kase("x", 0.7, false)], [kase("x", 0.5, true)]);
		expect(c.improved.map((r) => r.id)).toEqual(["x"]);
		expect(c.regressed).toEqual([]);
	});
	it("unchanged pass, delta exactly 0.1 is improved", () => {
		const c = pair([kase("x", 0.5, true)], [kase("x", 0.6, true)]);
		expect(c.improved.map((r) => r.id)).toEqual(["x"]);
	});
	it("skips a truncated last line and flags it", () => {
		const f = write("20260812T000000Z-claude.jsonl", [
			header("a"),
			kase("x", 1, true),
		]);
		appendFileSync(f, '{"type":"case","id":"y');
		const r = readResults(f);
		expect(r.truncated).toBe(true);
		expect(r.cases).toHaveLength(1);
		const c = compareRuns(f, f);
		expect(formatComparison(c)).toContain("最后一行不完整");
	});
	it("throws with the line number on a bad middle line", () => {
		const f = write("20260813T000000Z-claude.jsonl", [header("a")]);
		appendFileSync(f, `not json\n${JSON.stringify(kase("x", 1, true))}\n`);
		expect(() => readResults(f)).toThrow(/第 2 行/);
	});
});

describe("plugin fields", () => {
	const withPlugin = (
		runId: string,
		plugin: boolean,
		pluginSha: string | null,
	) => ({
		...header(runId),
		plugin,
		pluginSha,
	});

	it("old result files without plugin fields still read", () => {
		const f = write("20260901T000000Z-claude.jsonl", [
			header("old"),
			kase("x", 1, true),
			END,
		]);
		const r = readResults(f);
		expect(r.header.plugin).toBe(false);
		expect(r.header.pluginSha).toBeNull();
	});

	it("compare notes a plugin change", () => {
		const a = write("20260902T000000Z-claude.jsonl", [
			withPlugin("a", true, "0123456789abcdef"),
			kase("x", 1, true),
			END,
		]);
		const b = write("20260903T000000Z-claude.jsonl", [
			withPlugin("b", true, "fedcba9876543210"),
			kase("x", 1, true),
			END,
		]);
		const text = formatComparison(compareRuns(a, b));
		expect(text).toContain("插件内容变了");
		expect(text).not.toContain("一边带插件一边不带");
		expect(formatComparison(compareRuns(a, a))).not.toContain("插件");
	});

	it("compare notes one side without the plugin, but still compares", () => {
		const a = write("20260904T000000Z-claude.jsonl", [
			header("a"),
			kase("x", 0.5, false),
			END,
		]);
		const b = write("20260905T000000Z-claude.jsonl", [
			withPlugin("b", true, "0123456789abcdef"),
			kase("x", 1, true),
			END,
		]);
		const c = compareRuns(a, b);
		expect(c.improved.map((r) => r.id)).toEqual(["x"]);
		const text = formatComparison(c);
		expect(text).toContain("一边带插件一边不带，分数差异主要来自插件");
		expect(text).not.toContain("插件内容变了");
	});
});
