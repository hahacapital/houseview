import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildScenario,
	loadScenarios,
	type ScenarioDef,
} from "@houseview/evals";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
	FAKE_CLAUDE,
	FAKE_CODEX,
	FAKE_JUDGE,
	JUDGE_OUT,
	sourceHome,
	writeCases,
	writeScenario,
} from "../../evals/test/support/eval-env.js";

const main = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"src",
	"main.ts",
);
let src: string;
let evalsDir: string;
let dataDir: string;
let home: string;

function hv(...args: string[]) {
	const r = spawnSync(
		process.execPath,
		[...process.execArgv, "--import", "tsx", main, ...args],
		{
			env: {
				...process.env,
				HOUSEVIEW_HOME: home,
				HOUSEVIEW_EVALS_DIR: evalsDir,
				HOUSEVIEW_EVAL_DATA: dataDir,
				HOUSEVIEW_EVAL_CLAUDE_BIN: FAKE_CLAUDE,
				HOUSEVIEW_EVAL_CODEX_BIN: FAKE_CODEX,
				HOUSEVIEW_EVAL_JUDGE_BIN: FAKE_JUDGE,
				FAKE_JUDGE_OUT: JUDGE_OUT,
			},
			encoding: "utf8",
			timeout: 60_000,
		},
	);
	return { code: r.status, out: r.stdout, err: r.stderr };
}
const resultFiles = () => {
	const d = join(evalsDir, "results");
	return existsSync(d) ? readdirSync(d) : [];
};

beforeAll(async () => {
	src = sourceHome();
	evalsDir = mkdtempSync(join(tmpdir(), "hv-ecli-evals-"));
	dataDir = mkdtempSync(join(tmpdir(), "hv-ecli-data-"));
	home = mkdtempSync(join(tmpdir(), "hv-ecli-home-"));
	writeScenario(evalsDir, "t-baseline");
	writeCases(evalsDir);
	const def = loadScenarios(evalsDir).get("t-baseline") as ScenarioDef;
	await buildScenario(def, { sourceHome: src, dataDir, evalsDir });
}, 120_000);

afterAll(() => {
	for (const d of [src, evalsDir, dataDir, home])
		rmSync(d, { recursive: true, force: true });
});

test("eval list prints cases; --coverage exits 1 when a story has < 2 cases", () => {
	const l = hv("eval", "list");
	expect(l.code).toBe(0);
	expect(l.out).toContain("t-case-a");
	expect(l.out).toContain("t-baseline");
	const c = hv("eval", "list", "--coverage");
	expect(c.code).toBe(1);
	expect(c.out).toContain("S1  2");
});

test("eval run --dry-run prints the budget and writes nothing", () => {
	const r = hv("eval", "run", "--harness", "claude", "--dry-run");
	expect(r.code).toBe(0);
	expect(r.out).toContain("$2.00");
	expect(resultFiles()).toEqual([]);
});

test("eval run then compare", () => {
	const r = hv("eval", "run", "--harness", "claude", "--no-judge");
	expect(r.code, r.err).toBe(0);
	expect(r.out).toContain("及格");
	expect(resultFiles()).toHaveLength(1);
	const r2 = hv("eval", "run", "--harness", "claude", "--no-judge");
	expect(r2.code, r2.err).toBe(0);
	expect(r2.out).toContain("变好");
	expect(resultFiles()).toHaveLength(2);
	const c = hv("eval", "compare");
	expect(c.code, c.err).toBe(0);
	expect(c.out).toContain("变好");
	expect(c.out).toContain("变差");
	const s = hv("eval", "show", resultFiles()[0] as string, "t-case-a");
	expect(s.code, s.err).toBe(0);
	expect(s.out).toContain("t-case-a");
}, 120_000);
