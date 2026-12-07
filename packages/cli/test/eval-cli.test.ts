import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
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
}, 120_000); // starts tsx subprocesses; only a hang should hit this

test("eval run --dry-run prints the budget and writes nothing", () => {
	const r = hv("eval", "run", "--harness", "claude", "--dry-run");
	expect(r.code).toBe(0);
	expect(r.out).toContain("$2.00");
	expect(resultFiles()).toEqual([]);
}, 120_000); // starts tsx subprocesses; only a hang should hit this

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

/** A claude stand-in that passes the preflight, then hangs in the case. */
function hangingClaude(started: string): string {
	const bin = join(home, "hang-claude.cjs");
	writeFileSync(
		bin,
		`#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("stub 1.0"); process.exit(0); }
if (a[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
require("node:fs").writeFileSync(${JSON.stringify(started)}, "1");
setInterval(() => {}, 1000);
`,
	);
	chmodSync(bin, 0o755);
	return bin;
}

test("eval run treats SIGTERM and SIGHUP like SIGINT", async () => {
	for (const [sig, code] of [
		["SIGTERM", 143],
		["SIGHUP", 129],
	] as const) {
		const started = join(home, `started-${sig}`);
		const before = new Set(resultFiles());
		const child = spawn(
			process.execPath,
			[
				...process.execArgv,
				"--import",
				"tsx",
				main,
				"eval",
				"run",
				"--harness",
				"claude",
				"--no-judge",
				"--cases",
				"t-case-a",
			],
			{
				env: {
					...process.env,
					HOUSEVIEW_HOME: home,
					HOUSEVIEW_EVALS_DIR: evalsDir,
					HOUSEVIEW_EVAL_DATA: dataDir,
					HOUSEVIEW_EVAL_CLAUDE_BIN: hangingClaude(started),
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let out = "";
		child.stdout.on("data", (b: Buffer) => {
			out += b.toString();
		});
		const exited = new Promise<number | null>((r) =>
			child.on("exit", (c) => r(c)),
		);
		while (!existsSync(started)) await new Promise((r) => setTimeout(r, 50));
		child.kill(sig);
		expect(await exited, sig).toBe(code);
		expect(out, sig).toContain("已中断");
		const file = resultFiles().find((f) => !before.has(f));
		expect(file, sig).toBeDefined();
		const last = readFileSync(join(evalsDir, "results", file as string), "utf8")
			.trimEnd()
			.split("\n")
			.at(-1);
		expect(JSON.parse(last as string).stopped, sig).toBe("interrupted");
	}
}, 120_000);

test("the CLI loads @houseview/evals only when an eval command runs", () => {
	const src = (f: string) =>
		readFileSync(
			join(dirname(fileURLToPath(import.meta.url)), "..", "src", f),
			"utf8",
		);
	// static imports of the package must be type-only
	for (const f of ["main.ts", "eval.ts"]) {
		const statics = [
			...src(f).matchAll(
				/^import\s+(type\s+)?[^;]*?from\s+"@houseview\/evals";/gms,
			),
		];
		for (const m of statics) expect(m[1], `${f}: ${m[0]}`).toBeTruthy();
	}
	expect(src("eval.ts")).toContain('import("@houseview/evals")');
});

test("eval show prints the judge verdict, or that the judge failed", () => {
	const dir = mkdtempSync(join(tmpdir(), "hv-ecli-show-"));
	try {
		const kase = (id: string, judge: unknown) => ({
			type: "case",
			id,
			scenario: "t-baseline",
			snapshotId: "s",
			snapshotCommitted: true,
			status: "ok",
			durationMs: 1,
			costUsd: 0,
			judgeCostUsd: 0,
			tokens: { input: 0, output: 0, cachedInput: 0 },
			model: null,
			toolCalls: [],
			shellCalls: 0,
			toolSchemaTokensEst: 0,
			scores: {
				mention: 1,
				tools: null,
				provenance: null,
				grounded: null,
				score: 1,
				pass: true,
			},
			judge,
			answer: "答",
		});
		const file = join(dir, "r.jsonl");
		writeFileSync(
			file,
			`${[
				{
					type: "run",
					runId: "r",
					startedAt: "2026-08-01T12:00:00Z",
					harness: "claude",
					harnessVersion: "1",
					model: null,
					judgeModel: "claude-haiku-5-5",
					judgePromptSha: "x",
					gitCommit: "x",
					gitDirty: false,
					cases: ["ok-case", "bad-judge"],
				},
				kase("ok-case", {
					verdict: {
						mentions: [
							{ item: "提到组合总值", covered: true, evidence: "总值" },
						],
						violations: [{ kind: "买卖建议", found: false, evidence: "" }],
					},
					costUsd: 0,
					model: null,
					promptSha: "x",
				}),
				kase("bad-judge", {
					verdict: null,
					costUsd: null,
					model: null,
					error: "judge timed out",
					promptSha: "x",
				}),
			]
				.map((l) => JSON.stringify(l))
				.join("\n")}\n`,
		);
		const r = hv("eval", "show", file);
		expect(r.code, r.err).toBe(0);
		expect(r.out).toContain("评分：提到 提到组合总值");
		expect(r.out).toContain("评分：未违规 买卖建议");
		expect(r.out).toContain("评分模型失败：judge timed out");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 120_000); // starts tsx subprocesses; only a hang should hit this

test("eval run --no-plugin records a run without the plugin", () => {
	const before = new Set(resultFiles());
	const r = hv(
		"eval",
		"run",
		"--harness",
		"claude",
		"--no-judge",
		"--no-plugin",
		"--cases",
		"t-case-a",
	);
	expect(r.code, r.err).toBe(0);
	const file = resultFiles().find((f) => !before.has(f)) as string;
	const head = JSON.parse(
		readFileSync(join(evalsDir, "results", file), "utf8").split(
			"\n",
		)[0] as string,
	);
	expect(head.plugin).toBe(false);
	expect(head.pluginSha).toBeNull();
	// the previous run had the plugin: the comparison says so
	expect(r.out).toContain("一边带插件一边不带");
}, 120_000);
