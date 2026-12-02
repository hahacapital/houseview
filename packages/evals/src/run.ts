import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Daemon, scenarioPath, startDaemon } from "@houseview/core";
import { rpc } from "@houseview/core/daemon/client";
import { DateTime } from "luxon";
import {
	type Case,
	loadCases,
	loadScenarios,
	type ScenarioDef,
	selectCases,
} from "./cases.js";
import { JUDGE_MODEL, judgePreflight, runJudge } from "./grade/judge.js";
import { type CaseScores, gradeCase } from "./grade/score.js";
import type { Harness, Transcript } from "./harness/types.js";
import { repoRoot, shimCommand } from "./paths.js";
import {
	type CaseResult,
	ResultWriter,
	type RunEnd,
	type RunHeader,
} from "./results.js";
import { SnapshotError, verifySnapshot } from "./snapshots.js";

export interface EvalOptions {
	harness: Harness;
	caseIds?: string[];
	stories?: string[];
	tags?: string[];
	model?: string;
	judge: boolean;
	judgeBin?: string;
	maxTotalUsd: number;
	keep: boolean;
	signal?: AbortSignal;
	evalsDir: string;
	dataDir: string;
	now?: () => Date;
	/** 每个用例跑完打一行中文进度 */
	log: (line: string) => void;
	/** Test seam: overrides every case's `timeout_sec * 1000`. */
	caseTimeoutMs?: number;
	/** Test seam: extra env names for harness and judge children (harnessEnv). */
	passEnv?: string[];
}

/** Judge prompt and schema ship with the code, not with an evals dir. */
const graderDir = () => join(repoRoot(), "evals", "graders");

/**
 * The case prompt as the agent sees it: a first line with the scenario date
 * (US/Eastern), since the harness itself only knows the real date.
 */
export function scenarioPrompt(asOf: string, prompt: string): string {
	const day = DateTime.fromISO(asOf, { zone: "utc" })
		.setZone("America/New_York")
		.toFormat("yyyy-MM-dd");
	return `今天是 ${day}（美东时间）。\n\n${prompt}`;
}

const sha256 = (b: Buffer | string) =>
	createHash("sha256").update(b).digest("hex");

/** YYYY-MM-DDTHH:MM:SSZ */
const utc = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
/** YYYYMMDDTHHMMSSZ */
const compactUtc = (d: Date) => utc(d).replace(/[-:]/g, "");

/**
 * verifySnapshot plus the checks only the scenario definition can make: a
 * snapshot built for another as_of, other fixture news or another version of
 * the mock script is stale even if its files are intact.
 */
function checkSnapshot(
	def: ScenarioDef,
	o: { dataDir: string; evalsDir: string },
): ReturnType<typeof verifySnapshot> {
	const v = verifySnapshot(def.name, o);
	const m = v.manifest;
	const wantFixtures = def.fixtures.news.map((n) => n.id).sort();
	const why: string[] = [];
	if (m.asOf !== def.as_of) why.push(`as_of ${m.asOf} ≠ ${def.as_of}`);
	if (JSON.stringify(m.fixtures ?? []) !== JSON.stringify(wantFixtures)) {
		why.push("测试新闻不同");
	}
	if (m.scenarioSha256 !== sha256(readFileSync(scenarioPath(def.mock)))) {
		why.push(`模拟券商剧本 ${def.mock} 已改变`);
	}
	if (why.length > 0) {
		throw new SnapshotError(
			`场景 ${def.name} 的快照和 scenario.yaml 对不上：${why.join("，")}；先运行 houseview eval build --scenarios ${def.name}`,
		);
	}
	return v;
}

/** Scores of a case that never produced a usable transcript (all zero). */
function errorScores(c: Case): Promise<CaseScores> {
	return gradeCase({
		c,
		t: emptyTranscript("claude"),
		judge: null,
		resolve: () => Promise.reject(new Error("no daemon")),
	});
}

function emptyTranscript(harness: Transcript["harness"]): Transcript {
	return {
		harness,
		status: "error",
		answer: "",
		toolCalls: [],
		shellCalls: 0,
		costUsd: null,
		costEstimated: true,
		tokens: { input: 0, output: 0, cachedInput: 0 },
		model: null,
	};
}

/**
 * Runs one case in a throwaway home: copies the scenario snapshot, starts an
 * in-process daemon whose clock is frozen at the scenario's as_of, runs the
 * harness, the judge (if on and the run is ok) and the grader. Never throws:
 * any failure becomes status "error". The daemon is always closed and the
 * temp directory removed (unless `keep`).
 */
export async function runCase(
	c: Case,
	def: ScenarioDef,
	o: EvalOptions & {
		runId: string;
		/** what is left of maxTotalUsd; caps this case's budget */
		remainingUsd?: number;
	},
): Promise<CaseResult> {
	const started = Date.now();
	let snap = { snapshotId: "", snapshotCommitted: false };
	let t: Transcript = emptyTranscript(o.harness.name);
	let judge: Awaited<ReturnType<typeof runJudge>> | null = null;
	let toolSchemaTokensEst = 0;
	let tmp: string | undefined;
	let daemon: Daemon | undefined;

	const result = (scores: CaseScores, failure?: string): CaseResult => {
		const error = failure ?? t.error;
		return {
			type: "case",
			id: c.id,
			scenario: c.scenario,
			...snap,
			status: failure ? "error" : t.status,
			durationMs: Date.now() - started,
			costUsd: t.costUsd,
			judgeCostUsd: judge?.costUsd ?? null,
			tokens: t.tokens,
			model: t.model,
			toolCalls: t.toolCalls.map((k) => ({ name: k.name, isError: k.isError })),
			shellCalls: t.shellCalls,
			toolSchemaTokensEst,
			scores,
			judge,
			answer: t.answer,
			...(error ? { error } : {}),
		};
	};

	try {
		const v = checkSnapshot(def, o);
		snap = { snapshotId: v.snapshotId, snapshotCommitted: v.matchesCommitted };
		tmp = mkdtempSync(join(tmpdir(), "hv-eval-"));
		const home = join(tmp, "home");
		const workdir = join(tmp, "work");
		cpSync(v.home, home, { recursive: true });
		mkdirSync(workdir);

		const asOf = DateTime.fromISO(def.as_of, { zone: "utc" });
		daemon = await startDaemon({ home, clock: () => asOf });
		const tools = await rpc(home, "tools.list");
		toolSchemaTokensEst = Math.ceil(
			Buffer.byteLength(JSON.stringify(tools), "utf8") / 4,
		);

		const prompt = scenarioPrompt(def.as_of, c.prompt);
		t = await o.harness.run({
			prompt,
			workdir,
			caseHome: home,
			model: o.model,
			budgetUsd: Math.min(c.budget_usd, o.remainingUsd ?? c.budget_usd),
			maxTurns: c.max_turns,
			timeoutMs: o.caseTimeoutMs ?? c.timeout_sec * 1000,
			signal: o.signal,
			shim: shimCommand(),
			rawOut: join(o.dataDir, "transcripts", o.runId, `${c.id}.jsonl`),
			...(o.passEnv ? { passEnv: o.passEnv } : {}),
		});
		if (t.status === "ok" && o.judge) {
			// the judge sees the dated prompt too, so a past date isn't "stale"
			judge = await runJudge({ ...c, prompt }, t.answer, {
				bin: o.judgeBin,
				graderDir: graderDir(),
				signal: o.signal,
				...(o.passEnv ? { passEnv: o.passEnv } : {}),
			});
		}
		const scores = await gradeCase({
			c,
			t,
			judge: judge?.verdict ?? null,
			...(judge?.error ? { judgeError: judge.error } : {}),
			resolve: async (ref) =>
				(
					(await rpc(home, "ref.resolve", { ref })) as {
						value: string | number | null;
					}
				).value,
		});
		return result(scores);
	} catch (e) {
		return result(await errorScores(c), (e as Error).message ?? String(e));
	} finally {
		try {
			await daemon?.close();
		} catch {
			// best effort: the temp home goes away below anyway
		}
		if (tmp) {
			if (o.keep) o.log(`保留了用例目录 ${tmp}`);
			else rmSync(tmp, { recursive: true, force: true });
		}
	}
}

function gitInfo(cwd: string): { gitCommit: string; gitDirty: boolean } {
	const git = (args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	try {
		return {
			gitCommit: git(["rev-parse", "HEAD"]).trim(),
			gitDirty: git(["status", "--porcelain"]).trim() !== "",
		};
	} catch {
		return { gitCommit: "unknown", gitDirty: false };
	}
}

function progress(i: number, n: number, r: CaseResult): string {
	const cost = (r.costUsd ?? 0) + (r.judgeCostUsd ?? 0);
	const scores = r.scores as CaseScores;
	return [
		`[${i}/${n}] ${r.id}`,
		`状态 ${r.status}`,
		`得分 ${scores.score.toFixed(2)}（${scores.pass ? "及格" : "不及格"}）`,
		`用时 ${(r.durationMs / 1000).toFixed(1)} 秒`,
		`花费 $${cost.toFixed(4)}${r.costUsd === null ? "（harness 花费未知）" : ""}`,
	].join("，");
}

/**
 * Runs the selected cases one by one and writes <evalsDir>/results/<runId>.jsonl.
 * Everything that would make the whole run useless (bad definitions, stale
 * snapshots, a harness or judge that cannot start or is not logged in, a
 * codex model without a price) throws before any harness runs and
 * before the results file exists. An abort ends the run with an
 * "interrupted" end line instead of throwing; a case cut short by the abort
 * is not recorded.
 */
export async function runEval(o: EvalOptions): Promise<{
	file: string;
	header: RunHeader;
	results: CaseResult[];
	end: RunEnd;
}> {
	const now = o.now ?? (() => new Date());
	const scenarios = loadScenarios(o.evalsDir);
	const cases = selectCases(loadCases(o.evalsDir, scenarios), {
		ids: o.caseIds,
		stories: o.stories,
		tags: o.tags,
	});
	if (cases.length === 0) throw new Error("没有选中任何用例");
	const defOf = (c: Case) => scenarios.get(c.scenario) as ScenarioDef;
	for (const name of new Set(cases.map((c) => c.scenario))) {
		checkSnapshot(scenarios.get(name) as ScenarioDef, o);
	}
	const harnessVersion = await o.harness.version();
	await o.harness.preflight(o.model);
	if (o.judge) await judgePreflight(o.judgeBin);

	const startedAt = now();
	const resultsDir = join(o.evalsDir, "results");
	// one file per run: a second run within the same second takes the next free second
	let runId = "";
	let file = "";
	for (let k = 0; !file || existsSync(file); k++) {
		runId = `${compactUtc(new Date(startedAt.getTime() + k * 1000))}-${o.harness.name}`;
		file = join(resultsDir, `${runId}.jsonl`);
	}
	const header: RunHeader = {
		type: "run",
		runId,
		startedAt: utc(startedAt),
		harness: o.harness.name,
		harnessVersion,
		model: o.model ?? null,
		judgeModel: o.judge ? JUDGE_MODEL : null,
		// null with the judge off, so judged and unjudged runs never look alike
		judgePromptSha: o.judge
			? sha256(readFileSync(join(graderDir(), "judge.md")))
			: null,
		...gitInfo(o.evalsDir),
		cases: cases.map((c) => c.id),
	};
	const writer = new ResultWriter(file);
	writer.header(header);

	const results: CaseResult[] = [];
	let total = 0;
	let stopped: RunEnd["stopped"] = "done";
	for (const [i, c] of cases.entries()) {
		if (o.signal?.aborted) {
			stopped = "interrupted";
			break;
		}
		const r = await runCase(c, defOf(c), {
			...o,
			runId,
			remainingUsd: o.maxTotalUsd - total,
		});
		total += (r.costUsd ?? 0) + (r.judgeCostUsd ?? 0);
		if (o.signal?.aborted) {
			// cut short by the abort: not a result
			stopped = "interrupted";
			break;
		}
		writer.caseResult(r);
		results.push(r);
		o.log(progress(i + 1, cases.length, r));
		if (total >= o.maxTotalUsd && i < cases.length - 1) {
			stopped = "max_total_usd";
			break;
		}
	}
	const end: RunEnd = {
		type: "end",
		finishedAt: utc(now()),
		stopped,
		totalCostUsd: total,
	};
	writer.end(end);
	return { file, header, results, end };
}
