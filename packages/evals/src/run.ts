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
import {
	type Daemon,
	type DaemonServices,
	PushService,
	scenarioPath,
	startDaemon,
} from "@houseview/core";
import { rpc } from "@houseview/core/daemon/client";
import { harnessEnv } from "@houseview/core/harness";
import { DateTime } from "luxon";
import {
	type Case,
	loadCases,
	loadScenarios,
	type ScenarioDef,
	selectCases,
} from "./cases.js";
import { writeCaseConfig } from "./config-preset.js";
import { JUDGE_MODEL, judgePreflight, runJudge } from "./grade/judge.js";
import { type CaseScores, gradeCase } from "./grade/score.js";
import type { Harness, Transcript } from "./harness/types.js";
import { bundleCommand, pluginDir, repoRoot } from "./paths.js";
import { checkHouseviewMcp, pluginSha } from "./plugin.js";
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
	/**
	 * Run with the plugin's skills (default true); false is the tools-only
	 * control (CLI --no-plugin). The MCP server is the plugin's bundle either way.
	 */
	plugin?: boolean;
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
	/** Test seam: the houseview MCP server instead of bundleCommand(). */
	mcpServer?: { command: string; args: string[] };
}

const usePlugin = (o: EvalOptions) => o.plugin !== false;

/**
 * The case daemon's push module: same service, but it never reaches Telegram.
 * The daemon runs inside `houseview eval run`, whose env may hold the owner's
 * TELEGRAM_BOT_TOKEN; the real module would long-poll that bot (taking its
 * updates) and send push_test or briefs to whatever chat a preset binds.
 */
export function offlinePush(svc: DaemonServices): PushService | undefined {
	if (svc.config === undefined) return undefined;
	return new PushService({
		state: svc.state,
		clock: svc.runtime.clock,
		config: svc.config,
		...(svc.vault ? { vault: svc.vault } : {}),
		// no updates ever; returns when the service closes
		poll: (offset, signal) =>
			new Promise((resolve) => {
				const done = () => resolve({ updates: [], nextOffset: offset });
				if (signal.aborted) done();
				else signal.addEventListener("abort", done, { once: true });
			}),
		channel: () => ({
			id: "telegram",
			send: async () => ({ remoteId: "eval" }),
			test: async () => ({
				ok: true,
				detail: "已发出测试消息（评测环境，没有真的发到 Telegram）",
			}),
			answerCallback: async () => {},
		}),
		log: () => {},
	});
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
			...(t.skills ? { skills: t.skills } : {}),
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
		// set up "a few minutes ago", so it reads as the user's latest change
		if (c.config) writeCaseConfig(home, c.config, asOf.minus({ minutes: 5 }));
		daemon = await startDaemon({
			home,
			clock: () => asOf,
			services: { push: offlinePush },
		});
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
			shim: o.mcpServer ?? bundleCommand(),
			...(usePlugin(o) ? { pluginDir: pluginDir() } : {}),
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
 * Starts the houseview MCP server once, the way the cases will (same command,
 * allowlisted env, an empty throwaway home), and lists its tools. codex gives
 * no sign of a server that fails to start (PROBE.md 计划 5 F8), so without
 * this every case would just run without houseview.
 */
async function mcpPreflight(o: EvalOptions): Promise<void> {
	const home = mkdtempSync(join(tmpdir(), "hv-eval-mcp-"));
	try {
		await checkHouseviewMcp(
			o.mcpServer ?? bundleCommand(),
			harnessEnv(process.env, home, o.passEnv),
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

/**
 * Runs the selected cases one by one and writes <evalsDir>/results/<runId>.jsonl.
 * Everything that would make the whole run useless (bad definitions, stale
 * snapshots, a harness or judge that cannot start or is not logged in, a
 * codex model without a price, a houseview MCP server that does not start,
 * codex seeing skills other than the plugin's) throws before any harness
 * runs and before the results file exists. An abort ends the run with an
 * "interrupted" end line instead of throwing; a case cut short by the abort
 * is not recorded, and neither is one that ran out of what was left of
 * maxTotalUsd (end line: stopped "max_total_usd", cutCase).
 */
export async function runEval(o: EvalOptions): Promise<{
	file: string;
	header: RunHeader;
	results: CaseResult[];
	end: RunEnd;
}> {
	if (!(Number.isFinite(o.maxTotalUsd) && o.maxTotalUsd > 0))
		throw new Error(`maxTotalUsd 必须是正数，收到 ${o.maxTotalUsd}`);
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
	const plugin = usePlugin(o);
	await o.harness.preflight(o.model, {
		...(plugin ? { pluginDir: pluginDir() } : {}),
		...(o.passEnv ? { passEnv: o.passEnv } : {}),
	});
	await mcpPreflight(o);
	if (plugin && o.harness.name === "codex")
		o.log("codex 评测没有 shell，技能正文通过工作目录的 AGENTS.md 预先提供");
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
		plugin,
		pluginSha: plugin ? pluginSha() : null,
	};
	const writer = new ResultWriter(file);
	writer.header(header);

	const results: CaseResult[] = [];
	let total = 0;
	let stopped: RunEnd["stopped"] = "done";
	let cutCase: string | undefined;
	for (const [i, c] of cases.entries()) {
		if (o.signal?.aborted) {
			stopped = "interrupted";
			break;
		}
		const remainingUsd = o.maxTotalUsd - total;
		const r = await runCase(c, defOf(c), { ...o, runId, remainingUsd });
		total += (r.costUsd ?? 0) + (r.judgeCostUsd ?? 0);
		if (o.signal?.aborted) {
			// cut short by the abort: not a result
			stopped = "interrupted";
			break;
		}
		if (r.status === "over_budget" && remainingUsd < c.budget_usd) {
			// ran out of what was left of the total, not of its own budget:
			// says nothing about the case, so it is not a result
			stopped = "max_total_usd";
			cutCase = c.id;
			o.log(`${c.id} 因为总预算用完没跑完，没有记录`);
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
		...(cutCase ? { cutCase } : {}),
	};
	writer.end(end);
	return { file, header, results, end };
}
