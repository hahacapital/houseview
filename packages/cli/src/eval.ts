import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Case, CaseResult, Comparison, Harness } from "@houseview/evals";
import type { Command } from "commander";

type Env = Record<string, string | undefined>;
type Out = (text: string) => void;

/** Loaded on first use: other commands never pull in the eval runner. */
const evals = () => import("@houseview/evals");

/** Signals that end a run the way Ctrl-C does, with their exit codes. */
const STOP_SIGNALS = { SIGINT: 130, SIGHUP: 129, SIGTERM: 143 } as const;

const list = (v: string | undefined): string[] | undefined =>
	v === undefined
		? undefined
		: v
				.split(",")
				.map((x) => x.trim())
				.filter(Boolean);

async function resultsDir(): Promise<string> {
	return join((await evals()).evalsDir(), "results");
}

async function resultFiles(): Promise<string[]> {
	const d = await resultsDir();
	return existsSync(d)
		? readdirSync(d)
				.filter((f) => f.endsWith(".jsonl"))
				.sort()
		: [];
}

/** A path as given, or a file name inside results/. */
async function resolveResult(f: string): Promise<string> {
	if (isAbsolute(f) || existsSync(f)) return f;
	const inDir = join(await resultsDir(), f);
	if (existsSync(inDir)) return inDir;
	throw new Error(`找不到结果文件：${f}`);
}

async function load() {
	const { evalsDir, loadCases, loadScenarios } = await evals();
	const dir = evalsDir();
	const scenarios = loadScenarios(dir);
	const cases = loadCases(dir, scenarios);
	return { scenarios, cases };
}

function runChild(
	args: string[],
	env: NodeJS.ProcessEnv,
	out: Out,
): Promise<void> {
	const main = join(
		dirname(fileURLToPath(import.meta.url)),
		`main${extname(fileURLToPath(import.meta.url))}`,
	);
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[...process.execArgv, main, ...args],
			{ env, stdio: ["ignore", "pipe", "inherit"] },
		);
		child.stdout.on("data", (b: Buffer) => out(b.toString().trimEnd()));
		child.on("error", reject);
		child.on("exit", (code) =>
			code === 0
				? resolve()
				: reject(
						new Error(`houseview ${args.join(" ")} 失败（退出码 ${code}）`),
					),
		);
	});
}

async function pickHarness(name: string, env: Env): Promise<Harness> {
	const { claudeHarness, codexHarness } = await evals();
	if (name === "claude") return claudeHarness(env.HOUSEVIEW_EVAL_CLAUDE_BIN);
	if (name === "codex") return codexHarness(env.HOUSEVIEW_EVAL_CODEX_BIN);
	throw new Error(`--harness 必须是 claude 或 codex，收到 ${name}`);
}

function printCase(out: Out, r: CaseResult, prompt: string | undefined): void {
	const s = r.scores as {
		mention: number | null;
		tools: number | null;
		provenance: number | null;
		grounded: number | null;
		score: number;
		pass: boolean;
		violations?: { kind: string; evidence: string }[];
		unsourced?: string[];
		badRefs?: string[];
		missingTools?: string[];
	};
	const n = (v: number | null | undefined) => (v == null ? "无" : v.toFixed(2));
	out(`=== ${r.id}（${r.status}）`);
	if (prompt !== undefined) out(`问题：${prompt}`);
	out(`答案：\n${r.answer}`);
	out(
		`分数：${n(s.score)}  ${s.pass ? "及格" : "不及格"}  提到 ${n(s.mention)}  工具 ${n(s.tools)}  出处 ${n(s.provenance)}  有据 ${n(s.grounded)}`,
	);
	if (s.missingTools?.length) out(`缺少工具：${s.missingTools.join("，")}`);
	if (s.unsourced?.length) out(`无出处数字：${s.unsourced.join("，")}`);
	if (s.badRefs?.length) out(`出处对不上：${s.badRefs.join("，")}`);
	for (const v of s.violations ?? []) out(`违规：${v.kind}  ${v.evidence}`);
	// r.judge is what runJudge returned: { verdict, error?, ... } or null
	const j = r.judge as {
		verdict: {
			mentions: { item: string; covered: boolean; evidence: string }[];
			violations: { kind: string; found: boolean; evidence: string }[];
		} | null;
		error?: string;
	} | null;
	for (const m of j?.verdict?.mentions ?? [])
		out(
			`评分：${m.covered ? "提到" : "没提到"} ${m.item}  证据：${m.evidence}`,
		);
	for (const v of j?.verdict?.violations ?? [])
		out(`评分：${v.found ? "违规" : "未违规"} ${v.kind}  证据：${v.evidence}`);
	if (j?.error) out(`评分模型失败：${j.error}`);
	if (r.error) out(`错误：${r.error}`);
}

export function registerEval(
	program: Command,
	_home: string,
	out: Out = (s) => process.stdout.write(`${s}\n`),
	env: Env = process.env,
): void {
	const ev = program.command("eval").description("评测");

	ev.command("list")
		.description("列出用例")
		.option("--coverage", "按故事统计用例数")
		.action(async (o: { coverage?: boolean }) => {
			const { coverage } = await evals();
			const { cases } = await load();
			if (o.coverage) {
				let thin = false;
				for (const [story, ids] of Object.entries(coverage(cases))) {
					out(`${story}  ${ids.length}`);
					if (ids.length < 2) thin = true;
				}
				if (thin) {
					out("有故事的用例少于 2 个");
					process.exitCode = 1;
				}
				return;
			}
			for (const c of cases)
				out(`${c.id}  ${c.stories.join(",")}  ${c.scenario}`);
		});

	ev.command("fetch")
		.description("把评测用的来源数据拉到 <evalDataDir>/source")
		.option("--since <date>", "起始日期", "2018-01-01")
		.action(async (o: { since: string }) => {
			const { evalDataDir } = await evals();
			const { scenarios } = await load();
			const symbols = new Set<string>(["WMT"]);
			const fred = new Set<string>();
			for (const def of scenarios.values()) {
				for (const s of def.require_series) {
					const y = /^yahoo:([^:]+):/.exec(s);
					if (y?.[1]) symbols.add(y[1]);
					const f = /^fred:(.+)$/.exec(s);
					if (f?.[1]) fred.add(f[1]);
				}
			}
			const source = join(evalDataDir(), "source");
			const childEnv = { ...process.env, ...env, HOUSEVIEW_HOME: source };
			await runChild(["init"], childEnv, out);
			await runChild(
				[
					"series",
					"fetch",
					"--since",
					o.since,
					"--symbols",
					[...symbols].sort().join(","),
					...(fred.size > 0 ? ["--fred", [...fred].sort().join(",")] : []),
				],
				childEnv,
				out,
			);
			await runChild(["news", "fetch", "--since", "2023-11-01"], childEnv, out);
			await runChild(["calendar", "fetch"], childEnv, out);
		});

	ev.command("build")
		.description("建场景快照")
		.option("--scenarios <list>", "场景名，逗号分隔")
		.option("--source <dir>", "来源目录")
		.action(async (o: { scenarios?: string; source?: string }) => {
			const { buildScenario, evalDataDir, evalsDir, snapshotId } =
				await evals();
			const { scenarios } = await load();
			const want = list(o.scenarios) ?? [...scenarios.keys()];
			for (const n of want)
				if (!scenarios.has(n)) throw new Error(`未知场景：${n}`);
			const sourceHome = o.source ?? join(evalDataDir(), "source");
			for (const n of want) {
				const def = scenarios.get(n);
				if (!def) continue;
				const m = await buildScenario(def, {
					sourceHome,
					dataDir: evalDataDir(),
					evalsDir: evalsDir(),
				});
				const news = Object.values(m.content?.news ?? {}).reduce(
					(a, b) => a + b,
					0,
				);
				out(
					`${n}  ${snapshotId(m)}  ${m.content?.series.length ?? 0}  ${news}  ${m.content?.calendar ?? 0}`,
				);
			}
		});

	ev.command("run")
		.description("跑评测")
		.requiredOption("--harness <name>", "claude 或 codex")
		.option("--cases <list>", "用例 id，逗号分隔")
		.option("--stories <list>", "故事，逗号分隔")
		.option("--tags <list>", "标签，逗号分隔")
		.option("--model <m>", "模型")
		.option("--no-judge", "不用评分模型")
		.option("--no-plugin", "不带插件（只有工具，没有技能）的对照")
		.option("--max-total-usd <n>", "总费用上限（美元）", "30")
		.option("--keep", "保留临时目录")
		.option("--dry-run", "只列出选中的用例和预算")
		.action(
			async (o: {
				harness: string;
				cases?: string;
				stories?: string;
				tags?: string;
				model?: string;
				judge: boolean;
				plugin: boolean;
				maxTotalUsd: string;
				keep?: boolean;
				dryRun?: boolean;
			}) => {
				const E = await evals();
				const filter = {
					ids: list(o.cases),
					stories: list(o.stories),
					tags: list(o.tags),
				};
				const maxTotalUsd = Number(o.maxTotalUsd);
				if (!Number.isFinite(maxTotalUsd) || maxTotalUsd <= 0)
					throw new Error(`--max-total-usd 必须是正数，收到 ${o.maxTotalUsd}`);
				if (o.dryRun) {
					const sel: Case[] = E.selectCases((await load()).cases, filter);
					if (sel.length === 0) throw new Error("没有选中任何用例");
					for (const c of sel) out(`${c.id}  ${c.budget_usd}`);
					const total = sel.reduce((a, c) => a + c.budget_usd, 0);
					out(`共 ${sel.length} 个用例，预算合计 $${total.toFixed(2)}`);
					return;
				}
				const harness = await pickHarness(o.harness, env);
				const ac = new AbortController();
				// the first stop signal ends the run cleanly (end line written)
				let stoppedBy: keyof typeof STOP_SIGNALS = "SIGINT";
				const handlers = (
					Object.keys(STOP_SIGNALS) as (keyof typeof STOP_SIGNALS)[]
				).map((sig) => {
					const h = () => {
						if (!ac.signal.aborted) stoppedBy = sig;
						ac.abort();
					};
					process.on(sig, h);
					return [sig, h] as const;
				});
				let res: Awaited<ReturnType<typeof E.runEval>>;
				try {
					res = await E.runEval({
						harness,
						...(filter.ids ? { caseIds: filter.ids } : {}),
						...(filter.stories ? { stories: filter.stories } : {}),
						...(filter.tags ? { tags: filter.tags } : {}),
						...(o.model ? { model: o.model } : {}),
						judge: o.judge,
						plugin: o.plugin,
						...(env.HOUSEVIEW_EVAL_JUDGE_BIN
							? { judgeBin: env.HOUSEVIEW_EVAL_JUDGE_BIN }
							: {}),
						maxTotalUsd,
						keep: o.keep === true,
						signal: ac.signal,
						evalsDir: E.evalsDir(),
						dataDir: E.evalDataDir(),
						log: out,
					});
				} finally {
					for (const [sig, h] of handlers) process.off(sig, h);
				}
				out(`结果：${res.file}`);
				out(E.formatSummary(E.runStats(res.results)));
				const prev = E.previousRun(await resultsDir(), res.file);
				if (prev) out(E.formatComparison(E.compareRuns(prev, res.file)));
				if (res.end.stopped === "max_total_usd")
					out("已达到费用上限，提前结束");
				if (res.end.cutCase)
					out(
						`最后一个用例 ${res.end.cutCase} 因为总预算用完没跑完，结果里没有它`,
					);
				if (res.end.stopped === "interrupted") {
					out("已中断");
					process.exitCode = STOP_SIGNALS[stoppedBy];
				}
			},
		);

	ev.command("compare")
		.description("比较两份结果")
		.argument("[a]", "结果文件")
		.argument("[b]", "结果文件")
		.action(async (a?: string, b?: string) => {
			const { compareRuns, formatComparison, previousRun } = await evals();
			let from: string;
			let to: string;
			if (a !== undefined && b !== undefined) {
				from = await resolveResult(a);
				to = await resolveResult(b);
			} else {
				if (a !== undefined) to = await resolveResult(a);
				else {
					const last = (await resultFiles()).at(-1);
					if (!last) throw new Error("results/ 里还没有结果");
					to = join(await resultsDir(), last);
				}
				const prev = previousRun(dirname(to), to);
				if (!prev) throw new Error(`${basename(to)} 没有可比较的上一份结果`);
				from = prev;
			}
			const c: Comparison = compareRuns(from, to);
			out(formatComparison(c));
		});

	ev.command("show")
		.description("看结果里的用例")
		.argument("<file>", "结果文件")
		.argument("[case-id]", "用例 id")
		.option("--sample <n>", "随机抽 n 条")
		.action(
			async (file: string, id: string | undefined, o: { sample?: string }) => {
				const { readResults, TRUNCATED_NOTE } = await evals();
				const r = readResults(await resolveResult(file));
				let picked = r.cases;
				if (id !== undefined) {
					picked = picked.filter((c) => c.id === id);
					if (picked.length === 0) throw new Error(`结果里没有用例 ${id}`);
				}
				if (o.sample !== undefined) {
					const n = Number(o.sample);
					if (!Number.isInteger(n) || n < 1)
						throw new Error(`--sample 必须是正整数，收到 ${o.sample}`);
					const pool = [...picked];
					for (let i = pool.length - 1; i > 0; i--) {
						const j = Math.floor(Math.random() * (i + 1));
						[pool[i], pool[j]] = [pool[j] as CaseResult, pool[i] as CaseResult];
					}
					picked = pool.slice(0, n);
				}
				let prompts = new Map<string, string>();
				try {
					prompts = new Map((await load()).cases.map((c) => [c.id, c.prompt]));
				} catch {
					// case files may have changed since the run
				}
				if (r.truncated) out(TRUNCATED_NOTE);
				for (const c of picked) printCase(out, c, prompts.get(c.id));
			},
		);
}
