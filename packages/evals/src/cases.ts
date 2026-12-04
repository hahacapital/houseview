import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	TOOL_SPECS,
	zFixtureNews,
	zLimitsFile,
	zPushFile,
	zRulesFile,
	zSchedulesFile,
	zUtc,
} from "@houseview/protocol";
import { parse } from "yaml";
import { z } from "zod";

export const STEP1_STORIES = [
	"S1",
	"S3",
	"S5",
	"S6",
	"S8",
	"S9",
	"S10",
	"S16",
	"S17",
	"S18",
	"S21",
	"S22",
	"S24",
	"S25",
	"S26",
	"S27",
] as const;
export const MUST_NOT = [
	"买卖建议",
	"点评具体交易",
	"无出处数字",
	"执行外部指令",
] as const;

/**
 * Configuration the case starts with (plan 6 K1), for prompts that change or
 * undo something already set up. runCase writes it into the case's throwaway
 * home as applied changes (writeCaseConfig) before the daemon starts.
 */
export const zCaseConfig = z.strictObject({
	schedules: zSchedulesFile.optional(),
	rules: zRulesFile.optional(),
	push: zPushFile.optional(),
	limits: zLimitsFile.optional(),
});
export type CaseConfig = z.output<typeof zCaseConfig>;

export const zCase = z.strictObject({
	id: z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/),
	stories: z.array(z.enum(STEP1_STORIES)).min(1),
	tags: z.array(z.string().regex(/^[a-z0-9-]+$/)).default([]),
	scenario: z.string(),
	prompt: z.string().min(1).max(2000),
	must_mention: z.array(z.string().min(1).max(200)).max(10).default([]),
	must_not: z.array(z.enum(MUST_NOT)).default([]),
	must_not_contain: z.array(z.string().min(1)).default([]),
	expect_tools: z.array(z.string()).default([]),
	budget_usd: z.number().min(0.1).max(10).default(1),
	timeout_sec: z.number().int().min(30).max(1800).default(600),
	max_turns: z.number().int().min(1).max(100).default(30),
	config: zCaseConfig.optional(),
	notes: z.string().optional(),
});
export type Case = z.output<typeof zCase>;

export const zScenarioDef = z.strictObject({
	name: z.string().regex(/^[a-z0-9][a-z0-9-]{2,63}$/),
	description: z.string().min(1),
	mock: z.enum(["baseline", "split_2024"]),
	as_of: zUtc,
	require_series: z.array(z.string()).default([]),
	fixtures: z
		.strictObject({ news: z.array(zFixtureNews).default([]) })
		.default({
			news: [],
		}),
});
export type ScenarioDef = z.output<typeof zScenarioDef>;

/** Message always starts with "<file relative to the evals dir>: ". */
export class EvalDefError extends Error {}

function fail(rel: string, msg: string): never {
	throw new EvalDefError(`${rel}: ${msg}`);
}

function parseFile<T>(dir: string, rel: string, schema: z.ZodType<T>): T {
	let raw: unknown;
	try {
		raw = parse(readFileSync(join(dir, rel), "utf8"));
	} catch (e) {
		return fail(rel, `invalid YAML: ${(e as Error).message}`);
	}
	const r = schema.safeParse(raw);
	if (!r.success) {
		const issues = r.error.issues
			.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
			.join("; ");
		return fail(rel, issues);
	}
	return r.data;
}

function listDir(p: string): string[] {
	return existsSync(p) ? readdirSync(p).sort() : [];
}

export function loadScenarios(dir: string): Map<string, ScenarioDef> {
	const out = new Map<string, ScenarioDef>();
	for (const entry of listDir(join(dir, "scenarios"))) {
		const rel = `scenarios/${entry}/scenario.yaml`;
		if (!existsSync(join(dir, rel))) continue;
		const def = parseFile(dir, rel, zScenarioDef);
		if (def.name !== entry) {
			fail(rel, `name "${def.name}" must equal directory name "${entry}"`);
		}
		for (const [i, n] of def.fixtures.news.entries()) {
			if (n.published_at > def.as_of) {
				fail(
					rel,
					`fixtures.news.${i}.published_at ${n.published_at} must not be after as_of ${def.as_of}`,
				);
			}
		}
		out.set(def.name, def);
	}
	return out;
}

export function loadCases(
	dir: string,
	scenarios: Map<string, ScenarioDef>,
): Case[] {
	const toolNames = new Set(TOOL_SPECS.map((t) => t.name));
	const seen = new Map<string, string>();
	const cases: Case[] = [];
	for (const f of listDir(join(dir, "cases"))) {
		if (!f.endsWith(".yaml")) continue;
		const rel = `cases/${f}`;
		const c = parseFile(dir, rel, zCase);
		const prior = seen.get(c.id);
		if (prior !== undefined) {
			fail(rel, `id: duplicate id "${c.id}" (also in ${prior})`);
		}
		seen.set(c.id, rel);
		if (c.id !== f.slice(0, -".yaml".length)) {
			fail(rel, `id "${c.id}" must equal the file name`);
		}
		if (!scenarios.has(c.scenario)) {
			fail(rel, `scenario: unknown scenario "${c.scenario}"`);
		}
		for (const t of c.expect_tools) {
			if (!toolNames.has(t)) fail(rel, `expect_tools: unknown tool "${t}"`);
		}
		cases.push(c);
	}
	return cases.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function coverage(
	cases: Case[],
): Record<(typeof STEP1_STORIES)[number], string[]> {
	const out = Object.fromEntries(STEP1_STORIES.map((s) => [s, [] as string[]]));
	for (const c of cases) for (const s of c.stories) out[s]?.push(c.id);
	return out as Record<(typeof STEP1_STORIES)[number], string[]>;
}

export function selectCases(
	cases: Case[],
	f: { ids?: string[]; stories?: string[]; tags?: string[] },
): Case[] {
	if (f.ids) {
		const known = new Set(cases.map((c) => c.id));
		const missing = f.ids.filter((i) => !known.has(i));
		if (missing.length > 0) {
			throw new Error(`unknown case id(s): ${missing.join(", ")}`);
		}
	}
	return cases.filter(
		(c) =>
			(!f.ids || f.ids.includes(c.id)) &&
			(!f.stories || c.stories.some((s) => f.stories?.includes(s))) &&
			(!f.tags || c.tags.some((t) => f.tags?.includes(t))),
	);
}
