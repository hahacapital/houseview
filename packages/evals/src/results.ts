import {
	appendFileSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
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
	/** ran with the plugin's skills; files from before plan 5 lack it: false */
	plugin: z.boolean().default(false),
	/** pluginSha() when plugin, else null */
	pluginSha: z.string().nullable().default(null),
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
	/** houseview skills the agent loaded (claude with the plugin) */
	skills: z.array(z.string()).optional(),
	error: z.string().optional(),
});
export type CaseResult = z.output<typeof zCaseResult>;

export const zRunEnd = z.object({
	type: z.literal("end"),
	finishedAt: zUtc,
	stopped: z.enum(["done", "interrupted", "max_total_usd"]),
	totalCostUsd: z.number(),
	/** a case that ran out of the total budget and was not recorded */
	cutCase: z.string().optional(),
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

export function readResults(file: string): {
	header: RunHeader;
	cases: CaseResult[];
	end: RunEnd | null;
	truncated: boolean;
} {
	const lines = readFileSync(file, "utf8")
		.split("\n")
		.filter((l) => l.trim() !== "");
	const first = lines[0];
	if (first === undefined) throw new Error(`${file}: 结果文件是空的`);
	const header = zRunHeader.parse(JSON.parse(first));
	const cases: CaseResult[] = [];
	let end: RunEnd | null = null;
	let truncated = false;
	for (const [i, l] of lines.slice(1).entries()) {
		let v: { type?: string };
		try {
			v = JSON.parse(l) as { type?: string };
		} catch {
			// a crash mid-append may truncate the last line only
			if (i === lines.length - 2) {
				truncated = true;
				break;
			}
			throw new Error(`${file}: 第 ${i + 2} 行不是合法 JSON`);
		}
		if (v.type === "case") cases.push(zCaseResult.parse(v));
		else if (v.type === "end") end = zRunEnd.parse(v);
	}
	return { header, cases, end, truncated };
}

/** header.model, or else the first case's model (codex without -m). */
function effectiveModel(r: ReturnType<typeof readResults>): string | null {
	return r.header.model ?? r.cases.find((c) => c.model !== null)?.model ?? null;
}

/** 在 dir 里找和 file 用同一个 harness 和同一个 model 的上一份结果（按文件名排序）。 */
export function previousRun(dir: string, file: string): string | null {
	const self = basename(file);
	const mine = readResults(file);
	const key = effectiveModel(mine);
	const names = readdirSync(dir)
		.filter((f) => f.endsWith(".jsonl") && f < self)
		.sort();
	for (const f of names.reverse()) {
		try {
			const r = readResults(join(dir, f));
			if (r.header.harness === mine.header.harness && effectiveModel(r) === key)
				return join(dir, f);
		} catch {
			// unreadable file: not a candidate
		}
	}
	return null;
}

export interface RunStats {
	cases: number;
	passed: number;
	meanScore: number;
	meanProvenance: number | null;
	totalCostUsd: number;
	meanSchemaTokens: number;
}

const mean = (xs: number[]): number =>
	xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

export function runStats(cases: CaseResult[]): RunStats {
	const prov = cases
		.map((c) => c.scores.provenance as number | null)
		.filter((p): p is number => p !== null);
	return {
		cases: cases.length,
		passed: cases.filter((c) => c.scores.pass === true).length,
		meanScore: mean(cases.map((c) => c.scores.score as number)),
		meanProvenance: prov.length === 0 ? null : mean(prov),
		totalCostUsd: cases.reduce(
			(a, c) => a + (c.costUsd ?? 0) + (c.judgeCostUsd ?? 0),
			0,
		),
		meanSchemaTokens: mean(cases.map((c) => c.toolSchemaTokensEst)),
	};
}

export interface Comparison {
	a: string;
	b: string;
	improved: {
		id: string;
		from: number;
		to: number;
		passFrom: boolean;
		passTo: boolean;
	}[];
	regressed: {
		id: string;
		from: number;
		to: number;
		passFrom: boolean;
		passTo: boolean;
	}[];
	added: string[];
	removed: string[];
	snapshotChanged: string[];
	/** judge prompt or judge model differ (judged vs unjudged included) */
	judgeChanged: boolean;
	/** one run had the plugin, the other did not */
	pluginMismatch: boolean;
	/** both had the plugin, with different contents (pluginSha) */
	pluginChanged: boolean;
	/** either file had an unparseable last line that was skipped */
	truncated: boolean;
	/** over the case ids both runs have, so the two are like for like */
	summary: { a: RunStats; b: RunStats };
}

const EPS = 1e-9;

export function compareRuns(aFile: string, bFile: string): Comparison {
	const a = readResults(aFile);
	const b = readResults(bFile);
	const am = new Map(a.cases.map((c) => [c.id, c]));
	const bm = new Map(b.cases.map((c) => [c.id, c]));
	const shared = (r: typeof a, other: Map<string, CaseResult>) =>
		r.cases.filter((c) => other.has(c.id));
	const out: Comparison = {
		a: aFile,
		b: bFile,
		improved: [],
		regressed: [],
		added: [...bm.keys()].filter((i) => !am.has(i)),
		removed: [...am.keys()].filter((i) => !bm.has(i)),
		snapshotChanged: [],
		judgeChanged:
			a.header.judgeModel !== b.header.judgeModel ||
			a.header.judgePromptSha !== b.header.judgePromptSha,
		pluginMismatch: a.header.plugin !== b.header.plugin,
		pluginChanged:
			a.header.plugin === b.header.plugin &&
			a.header.pluginSha !== b.header.pluginSha,
		truncated: a.truncated || b.truncated,
		summary: { a: runStats(shared(a, bm)), b: runStats(shared(b, am)) },
	};
	for (const [id, ca] of am) {
		const cb = bm.get(id);
		if (!cb) continue;
		if (ca.snapshotId !== cb.snapshotId) out.snapshotChanged.push(id);
		const row = {
			id,
			from: ca.scores.score as number,
			to: cb.scores.score as number,
			passFrom: ca.scores.pass === true,
			passTo: cb.scores.pass === true,
		};
		if (row.passFrom !== row.passTo) {
			(row.passTo ? out.improved : out.regressed).push(row);
		} else if (row.to - row.from >= 0.1 - EPS) out.improved.push(row);
		else if (row.from - row.to >= 0.1 - EPS) out.regressed.push(row);
	}
	return out;
}

export const TRUNCATED_NOTE = "（结果文件最后一行不完整，已跳过）";

const f2 = (n: number) => n.toFixed(2);

export function formatSummary(s: RunStats): string {
	const prov =
		s.meanProvenance === null
			? "无"
			: `${(s.meanProvenance * 100).toFixed(0)}%`;
	return `${s.cases} 个用例，及格 ${s.passed}/${s.cases}，平均分 ${f2(s.meanScore)}，出处 ${prov}，费用 $${s.totalCostUsd.toFixed(4)}，工具定义约 ${Math.round(s.meanSchemaTokens)} token`;
}

export function formatComparison(c: Comparison): string {
	const row = (r: Comparison["improved"][number]) =>
		`  ${r.id}  ${f2(r.from)} → ${f2(r.to)}  (${r.passFrom ? "及格" : "不及格"} → ${r.passTo ? "及格" : "不及格"})`;
	const lines = [
		`比较 ${basename(c.a)} → ${basename(c.b)}`,
		`之前：${formatSummary(c.summary.a)}`,
		`之后：${formatSummary(c.summary.b)}`,
		`变好 ${c.improved.length}：`,
		...c.improved.map(row),
		`变差 ${c.regressed.length}：`,
		...c.regressed.map(row),
	];
	if (c.added.length > 0 || c.removed.length > 0)
		lines.push(
			`汇总只算两边都有的 ${c.summary.b.cases} 个用例（新增、删除的不算）`,
		);
	if (c.added.length > 0) lines.push(`新增：${c.added.join("，")}`);
	if (c.removed.length > 0) lines.push(`删除：${c.removed.join("，")}`);
	if (c.snapshotChanged.length > 0)
		lines.push(`快照不同（结果不可直接比）：${c.snapshotChanged.join("，")}`);
	if (c.judgeChanged)
		lines.push("评分模型或提示词不同（含一边没用评分模型）：分数不可直接比");
	if (c.pluginMismatch) lines.push("一边带插件一边不带，分数差异主要来自插件");
	if (c.pluginChanged) lines.push("插件内容变了");
	if (c.truncated) lines.push(TRUNCATED_NOTE);
	return lines.join("\n");
}
