import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type Case,
	coverage,
	EvalDefError,
	evalDataDir,
	evalsDir,
	loadCases,
	loadScenarios,
	repoRoot,
	STEP1_STORIES,
	selectCases,
	shimCommand,
} from "../src/index.js";

let dir: string;
let saved: string | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "hv-evals-"));
	saved = process.env.HOUSEVIEW_EVALS_DIR;
	process.env.HOUSEVIEW_EVALS_DIR = dir;
});
afterEach(() => {
	if (saved === undefined) delete process.env.HOUSEVIEW_EVALS_DIR;
	else process.env.HOUSEVIEW_EVALS_DIR = saved;
	rmSync(dir, { recursive: true, force: true });
});

function put(rel: string, body: string): void {
	const p = join(dir, rel);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, body);
}
const SCENARIO = `name: base-one
description: baseline
mock: baseline
as_of: 2024-06-03T00:00:00Z
`;
const caseYaml = (id: string, extra = "") => `id: ${id}
stories: [S1]
scenario: base-one
prompt: hello
${extra}`;

function load(): Case[] {
	return loadCases(dir, loadScenarios(dir));
}
function err(fn: () => unknown): EvalDefError {
	try {
		fn();
	} catch (e) {
		expect(e).toBeInstanceOf(EvalDefError);
		return e as EvalDefError;
	}
	throw new Error("expected throw");
}

describe("paths", () => {
	it("resolves root, dirs and shim", () => {
		// whatever the clone is called: the workspace root above this test
		expect(existsSync(join(repoRoot(), "pnpm-workspace.yaml"))).toBe(true);
		expect(import.meta.dirname.startsWith(join(repoRoot(), "packages"))).toBe(
			true,
		);
		expect(evalsDir()).toBe(dir);
		const d = process.env.HOUSEVIEW_EVAL_DATA;
		delete process.env.HOUSEVIEW_EVAL_DATA;
		expect(evalDataDir()).toBe(join(dir, ".data"));
		if (d !== undefined) process.env.HOUSEVIEW_EVAL_DATA = d;
		const s = shimCommand();
		expect(s.command).toBe(join(repoRoot(), "node_modules/.bin/tsx"));
		expect(s.args).toEqual([join(repoRoot(), "packages/shim/src/main.ts")]);
	});
});

describe("cases", () => {
	it("loads a valid case and scenario", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put("cases/first-case.yaml", caseYaml("first-case"));
		const sc = loadScenarios(dir);
		expect(sc.get("base-one")?.fixtures.news).toEqual([]);
		const [c] = load();
		expect(c?.budget_usd).toBe(1);
		expect(c?.timeout_sec).toBe(600);
		expect(c?.max_turns).toBe(30);
		expect(c?.tags).toEqual([]);
	});

	it("case file name must equal id", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put("cases/foo.yaml", caseYaml("bar-case"));
		expect(err(load).message.startsWith("cases/foo.yaml: ")).toBe(true);
	});

	it("scenario dir name must equal name", () => {
		put("scenarios/other-dir/scenario.yaml", SCENARIO);
		const e = err(() => loadScenarios(dir));
		expect(e.message.startsWith("scenarios/other-dir/scenario.yaml: ")).toBe(
			true,
		);
	});

	it("unknown scenario", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put(
			"cases/first-case.yaml",
			caseYaml("first-case").replace("base-one", "nope-xx"),
		);
		const e = err(load);
		expect(e.message).toContain("scenario");
		expect(e.message.startsWith("cases/first-case.yaml: ")).toBe(true);
	});

	it("unknown expect_tools", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put(
			"cases/first-case.yaml",
			caseYaml("first-case", "expect_tools: [config_apply]\n"),
		);
		expect(err(load).message).toContain("expect_tools");
	});

	it("unknown story", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put(
			"cases/first-case.yaml",
			caseYaml("first-case").replace("[S1]", "[S2]"),
		);
		expect(err(load).message).toContain("stories");
	});

	it("duplicate id across files", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put("cases/aaa.yaml", caseYaml("aaa"));
		put("cases/bbb.yaml", caseYaml("aaa"));
		const e = err(load);
		expect(e.message.startsWith("cases/bbb.yaml: ")).toBe(true);
		expect(e.message).toContain("duplicate id");
	});

	it("unknown keys are rejected", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put(
			"cases/first-case.yaml",
			caseYaml("first-case", "must_mention_all: [x]\n"),
		);
		expect(err(load).message).toContain("must_mention_all");
	});

	it("fixture news must be before as_of", () => {
		put(
			"scenarios/base-one/scenario.yaml",
			`${SCENARIO}fixtures:
  news:
    - id: fixture:late
      symbols: [AAA]
      title: t
      summary: s
      url: https://example.com/a
      published_at: 2024-06-04T00:00:00Z
`,
		);
		const e = err(() => loadScenarios(dir));
		expect(e.message).toContain("published_at");
		expect(e.message.startsWith("scenarios/base-one/scenario.yaml: ")).toBe(
			true,
		);
	});

	it("coverage lists case ids per story", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put("cases/first-case.yaml", caseYaml("first-case"));
		const cov = coverage(load());
		for (const s of STEP1_STORIES) expect(cov[s]).toBeDefined();
		expect(cov.S1).toEqual(["first-case"]);
		expect(cov.S3).toEqual([]);
	});
});

describe("selectCases", () => {
	function setup(): Case[] {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put("cases/aaa.yaml", caseYaml("aaa", "tags: [fast]\n"));
		put(
			"cases/bbb.yaml",
			caseYaml("bbb", "tags: [fast, slow]\n").replace("[S1]", "[S3]"),
		);
		put("cases/ccc.yaml", caseYaml("ccc"));
		return load();
	}
	it("returns all with no filter, sorted", () => {
		expect(selectCases(setup(), {}).map((c) => c.id)).toEqual([
			"aaa",
			"bbb",
			"ccc",
		]);
	});
	it("intersects ids, stories, tags", () => {
		const cs = setup();
		expect(selectCases(cs, { tags: ["fast"] }).map((c) => c.id)).toEqual([
			"aaa",
			"bbb",
		]);
		expect(
			selectCases(cs, { tags: ["fast"], stories: ["S3"] }).map((c) => c.id),
		).toEqual(["bbb"]);
		expect(
			selectCases(cs, { ids: ["aaa", "bbb"], stories: ["S1"] }).map(
				(c) => c.id,
			),
		).toEqual(["aaa"]);
	});
	it("throws on unknown ids", () => {
		expect(() => selectCases(setup(), { ids: ["aaa", "zzz", "yyy"] })).toThrow(
			/zzz.*yyy/,
		);
	});
});
