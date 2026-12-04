import { createHash } from "node:crypto";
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
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
	buildScenario,
	bundleCommand,
	type CaseResult,
	claudeHarness,
	codexHarness,
	type EvalOptions,
	type Harness,
	JUDGE_MODEL,
	loadScenarios,
	pluginDir,
	pluginSha,
	pluginSkillNames,
	repoRoot,
	runEval,
	type ScenarioDef,
	SnapshotError,
	scenarioPrompt,
	zCaseResult,
	zRunEnd,
	zRunHeader,
} from "../src/index.js";
import {
	AS_OF,
	FAKE_CLAUDE,
	FAKE_CODEX,
	FAKE_JUDGE,
	JUDGE_OUT,
	sourceHome,
	writeCases,
	writeScenario,
} from "./support/eval-env.js";

let src: string;
let evalsDir: string;
let dataDir: string;
let scratch: string;
let marker: string;
const ENV_KEYS = [
	"FAKE_EXTRA_SKILL",
	"FAKE_PREFIX",
	"FAKE_SKILL",
	"FAKE_MODE",
	"FAKE_MODE_MATCH",
	"FAKE_MARKER",
	"FAKE_TOOL",
	"FAKE_JUDGE_OUT",
	"FAKE_JUDGE_MODE",
	"ANTHROPIC_API_KEY",
	"SEC_USER_AGENT",
	"FRED_API_KEY",
];
/** What the fakes read; harnessEnv drops everything else (test seam). */
const FAKE_ENV = [
	"FAKE_EXTRA_SKILL",
	"FAKE_PREFIX",
	"FAKE_SKILL",
	"FAKE_MODE",
	"FAKE_MODE_MATCH",
	"FAKE_MARKER",
	"FAKE_TOOL",
	"FAKE_JUDGE_OUT",
	"FAKE_JUDGE_ARGS",
	"FAKE_JUDGE_MODE",
];
const savedTmpdir = process.env.TMPDIR;
let caseTmp: string;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeAll(async () => {
	src = sourceHome();
	evalsDir = mkdtempSync(join(tmpdir(), "hv-evt-evals-"));
	dataDir = mkdtempSync(join(tmpdir(), "hv-evt-data-"));
	scratch = mkdtempSync(join(tmpdir(), "hv-evt-scratch-"));
	// runEval's hv-eval-* case dirs land here, so leftover checks don't see
	// dirs from other test files running in parallel (eval-cli)
	caseTmp = mkdtempSync(join(tmpdir(), "hv-evt-tmp-"));
	process.env.TMPDIR = caseTmp;
	writeScenario(evalsDir, "t-baseline");
	writeCases(evalsDir);
	const def = loadScenarios(evalsDir).get("t-baseline") as ScenarioDef;
	await buildScenario(def, { sourceHome: src, dataDir, evalsDir });
}, 120_000);

afterAll(() => {
	if (savedTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = savedTmpdir;
	for (const d of [src, evalsDir, dataDir, scratch, caseTmp])
		rmSync(d, { recursive: true, force: true });
});

let n = 0;
let before: Set<string>;
const evalTmps = () =>
	new Set(readdirSync(caseTmp).filter((f) => f.startsWith("hv-eval-")));
afterEach(() => {
	for (const k of ENV_KEYS) {
		if (saved[k] === undefined) delete process.env[k];
		else process.env[k] = saved[k];
	}
});
const setup = () => {
	marker = join(scratch, `marker-${++n}.jsonl`);
	process.env.FAKE_MARKER = marker;
	process.env.FAKE_JUDGE_OUT = JUDGE_OUT;
	before = evalTmps();
};
/** hv-eval-* dirs created since setup(). */
const leftovers = () => [...evalTmps()].filter((d) => !before.has(d));

const opts = (o: Partial<EvalOptions> = {}): EvalOptions => ({
	harness: claudeHarness(FAKE_CLAUDE),
	judge: true,
	judgeBin: FAKE_JUDGE,
	maxTotalUsd: 10,
	keep: false,
	evalsDir,
	dataDir,
	log: () => {},
	passEnv: FAKE_ENV,
	...o,
});

const lines = (file: string) =>
	readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.map((l) => JSON.parse(l) as Record<string, unknown>);

/** The harness invocations recorded by the fake (version checks excluded). */
const runs = () =>
	existsSync(marker)
		? readFileSync(marker, "utf8")
				.trimEnd()
				.split("\n")
				.map(
					(l) =>
						JSON.parse(l) as {
							kind: string;
							args: string[];
							env: Record<string, string>;
							cwd: string;
							agentSkills?: string[];
							agentsMd?: string;
							mcp?: { command: string; args: string[] };
						},
				)
				.filter((r) => r.kind === "run")
		: [];

const expectValidLines = (file: string) => {
	const ls = lines(file);
	expect(zRunHeader.parse(ls[0]).type).toBe("run");
	for (const l of ls.slice(1, -1)) zCaseResult.parse(l);
	return zRunEnd.parse(ls.at(-1));
};

function expectOkCase(r: CaseResult) {
	expect(r.status).toBe("ok");
	expect(r.toolCalls[0]?.name).toBe("portfolio_get");
	expect(r.scores.provenance).toBe(1);
	expect(r.toolSchemaTokensEst).toBeGreaterThan(0);
	expect(r.answer).toMatch(/^总值 /);
}

describe("runEval end-to-end", () => {
	it("end-to-end with fake claude", async () => {
		setup();
		const logged: string[] = [];
		const out = await runEval(opts({ log: (l) => logged.push(l) }));
		const ls = lines(out.file);
		expect(ls).toHaveLength(4);
		expect(dirname(out.file)).toBe(join(evalsDir, "results"));
		expect(basename(out.file)).toMatch(/^\d{8}T\d{6}Z-claude\.jsonl$/);

		const h = zRunHeader.parse(ls[0]);
		expect(h).toEqual(out.header);
		expect(h.runId).toBe(basename(out.file, ".jsonl"));
		expect(h.harness).toBe("claude");
		expect(h.harnessVersion).toBe("fake 1.0");
		expect(h.cases).toEqual(["t-case-a", "t-case-b"]);
		expect(h.judgeModel).toBe(JUDGE_MODEL);
		expect(h.judgePromptSha).toBe(
			createHash("sha256")
				.update(readFileSync(join(repoRoot(), "evals", "graders", "judge.md")))
				.digest("hex"),
		);
		// the temp evals dir is outside any git repository
		expect(h.gitCommit).toBe("unknown");
		expect(h.gitDirty).toBe(false);

		const cases = ls.slice(1, 3).map((l) => zCaseResult.parse(l));
		expect(cases).toEqual(out.results);
		expect(cases.map((c) => c.id)).toEqual(["t-case-a", "t-case-b"]);
		for (const c of cases) {
			expectOkCase(c);
			expect(c.scenario).toBe("t-baseline");
			expect(c.snapshotId).toMatch(/^[0-9a-f]{16}$/);
			expect(c.snapshotCommitted).toBe(true);
			expect(c.costUsd).toBe(0.0012);
			expect(c.judgeCostUsd).toBeGreaterThan(0);
			expect(c.scores.mention).toBe(1);
			expect(c.scores.tools).toBe(1);
			expect(c.scores.pass).toBe(true);
			expect(c.model).toBe("fake-model");
			expect(
				existsSync(join(dataDir, "transcripts", h.runId, `${c.id}.jsonl`)),
			).toBe(true);
		}
		const end = zRunEnd.parse(ls[3]);
		expect(end).toEqual(out.end);
		expect(end.stopped).toBe("done");
		expect(end.totalCostUsd).toBeCloseTo(
			cases.reduce((a, c) => a + (c.costUsd ?? 0) + (c.judgeCostUsd ?? 0), 0),
		);
		expect(logged).toHaveLength(2);
		expect(logged[0]).toContain("t-case-a");

		const homes = runs().map((r) => r.env.HOUSEVIEW_HOME as string);
		expect(homes).toHaveLength(2);
		for (const home of homes) expect(existsSync(dirname(home))).toBe(false);
		expect(leftovers()).toEqual([]);
	}, 60_000);

	it("end-to-end with fake codex", async () => {
		setup();
		const out = await runEval(opts({ harness: codexHarness(FAKE_CODEX) }));
		const ls = lines(out.file);
		expect(ls).toHaveLength(4);
		expect(basename(out.file)).toMatch(/-codex\.jsonl$/);
		expect(out.header.harness).toBe("codex");
		for (const c of out.results) {
			expectOkCase(c);
			expect(c.costUsd).toBeGreaterThan(0);
		}
		expect(out.end.stopped).toBe("done");
		expect(leftovers()).toEqual([]);
	}, 60_000);
});

describe("runEval guards", () => {
	it("refuses a stale snapshot before spawning", async () => {
		setup();
		const f = join(
			dataDir,
			"snapshots",
			"t-baseline",
			"home",
			"ledger",
			"transactions.jsonl",
		);
		const orig = readFileSync(f);
		const resultsBefore = existsSync(join(evalsDir, "results"))
			? readdirSync(join(evalsDir, "results"))
			: [];
		try {
			writeFileSync(f, Buffer.concat([orig, Buffer.from("\n")]));
			const err = await runEval(opts()).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(SnapshotError);
			expect((err as Error).message).toContain(
				"eval build --scenarios t-baseline",
			);
		} finally {
			writeFileSync(f, orig);
		}
		expect(existsSync(marker)).toBe(false);
		const resultsAfter = existsSync(join(evalsDir, "results"))
			? readdirSync(join(evalsDir, "results"))
			: [];
		expect(resultsAfter).toEqual(resultsBefore);
	});

	it("aborts when the harness preflight fails", async () => {
		setup();
		const resultsBefore = existsSync(join(evalsDir, "results"))
			? readdirSync(join(evalsDir, "results"))
			: [];
		await expect(
			runEval(opts({ harness: claudeHarness(join(scratch, "no-such-bin")) })),
		).rejects.toThrow(/no-such-bin/);
		const resultsAfter = existsSync(join(evalsDir, "results"))
			? readdirSync(join(evalsDir, "results"))
			: [];
		expect(resultsAfter).toEqual(resultsBefore);
		expect(existsSync(marker)).toBe(false);
		expect(leftovers()).toEqual([]);
	});

	/** A claude-like CLI whose `auth status` says logged out. */
	const loggedOut = () => {
		const bin = join(scratch, `logged-out-${n}.cjs`);
		writeFileSync(
			bin,
			`#!/usr/bin/env node
if (process.argv[2] === "--version") { console.log("stub 1.0"); process.exit(0); }
console.log(JSON.stringify({ loggedIn: false }));
process.exit(1);
`,
		);
		chmodSync(bin, 0o755);
		return bin;
	};
	const resultNames = () =>
		existsSync(join(evalsDir, "results"))
			? readdirSync(join(evalsDir, "results"))
			: [];

	it("aborts when the harness is not logged in", async () => {
		setup();
		const before = resultNames();
		await expect(
			runEval(opts({ harness: claudeHarness(loggedOut()) })),
		).rejects.toThrow(/没有登录/);
		expect(resultNames()).toEqual(before);
		expect(leftovers()).toEqual([]);
	});

	it("aborts when the judge is not logged in; no judge, no judge check", async () => {
		setup();
		const before = resultNames();
		await expect(runEval(opts({ judgeBin: loggedOut() }))).rejects.toThrow(
			/没有登录/,
		);
		expect(resultNames()).toEqual(before);
		expect(existsSync(marker)).toBe(false);
		const out = await runEval(
			opts({
				judge: false,
				judgeBin: join(scratch, "no-such-judge"),
				caseIds: ["t-case-a"],
			}),
		);
		expect(out.results.map((r) => r.status)).toEqual(["ok"]);
	}, 60_000);

	it("aborts when the codex model has no price", async () => {
		setup();
		const before = resultNames();
		await expect(
			runEval(
				opts({ harness: codexHarness(FAKE_CODEX), model: "gpt-unknown" }),
			),
		).rejects.toThrow(/gpt-unknown.*prices\.yaml/);
		expect(resultNames()).toEqual(before);
		expect(existsSync(marker)).toBe(false);
	});

	it("rejects a scenario whose definition no longer matches its snapshot", async () => {
		setup();
		const file = join(evalsDir, "scenarios", "t-baseline", "scenario.yaml");
		const orig = readFileSync(file, "utf8");
		try {
			writeFileSync(
				file,
				orig.replace("2026-08-01T12:00:00Z", "2026-07-01T12:00:00Z"),
			);
			await expect(runEval(opts())).rejects.toThrow(
				/eval build --scenarios t-baseline/,
			);
		} finally {
			writeFileSync(file, orig);
		}
		expect(existsSync(marker)).toBe(false);
	});
});

describe("runCase failure paths", () => {
	it("cleans up after a timed-out case", async () => {
		setup();
		process.env.FAKE_MODE = "hang";
		process.env.FAKE_MODE_MATCH = "t-case-a";
		const out = await runEval(opts({ caseTimeoutMs: 5000 }));
		const [a, b] = out.results;
		expect(a?.status).toBe("timeout");
		expect(a?.scores.score).toBe(0);
		expect(b?.status).toBe("ok");
		const homes = runs().map((r) => r.env.HOUSEVIEW_HOME as string);
		expect(homes).toHaveLength(2);
		for (const home of homes) {
			expect(existsSync(join(home, "run", "houseviewd.sock"))).toBe(false);
			expect(existsSync(dirname(home))).toBe(false);
		}
		expect(leftovers()).toEqual([]);
	}, 60_000);

	it("abort keeps finished lines and cleans up", async () => {
		setup();
		const ac = new AbortController();
		const out = await runEval(
			opts({ signal: ac.signal, log: () => ac.abort() }),
		);
		const ls = lines(out.file);
		expect(ls).toHaveLength(3);
		const end = expectValidLines(out.file);
		expect(end.stopped).toBe("interrupted");
		expect(out.results.map((r) => r.id)).toEqual(["t-case-a"]);
		expect(leftovers()).toEqual([]);
	}, 60_000);

	it("an abort during a case does not record it", async () => {
		setup();
		process.env.FAKE_MODE = "hang";
		const ac = new AbortController();
		const p = runEval(opts({ signal: ac.signal }));
		// abort once the fake harness is running
		while (runs().length === 0) await new Promise((r) => setTimeout(r, 50));
		ac.abort();
		const out = await p;
		expect(lines(out.file)).toHaveLength(2);
		expect(expectValidLines(out.file).stopped).toBe("interrupted");
		expect(out.results).toEqual([]);
		for (const r of runs())
			expect(existsSync(dirname(r.env.HOUSEVIEW_HOME as string))).toBe(false);
		expect(leftovers()).toEqual([]);
	}, 60_000);

	it("max_total_usd stops the run", async () => {
		setup();
		const out = await runEval(opts({ maxTotalUsd: 0.0001 }));
		expect(lines(out.file)).toHaveLength(3);
		expect(out.results).toHaveLength(1);
		expect(out.end.stopped).toBe("max_total_usd");
		expect(out.end.totalCostUsd).toBeGreaterThanOrEqual(0.0001);
	}, 60_000);

	it("each case's budget is capped by what is left of max_total_usd", async () => {
		setup();
		const real = claudeHarness(FAKE_CLAUDE);
		const budgets: number[] = [];
		const spy: Harness = {
			name: "claude",
			version: () => real.version(),
			preflight: (m) => real.preflight(m),
			run: (r) => {
				budgets.push(r.budgetUsd);
				return real.run(r);
			},
		};
		await runEval(opts({ harness: spy, judge: false, maxTotalUsd: 0.5 }));
		expect(budgets).toHaveLength(2);
		expect(budgets[0]).toBe(0.5); // case budget_usd is 1
		expect(budgets[1]).toBeCloseTo(0.5 - 0.0012, 10);
	}, 60_000);

	it("env leak is recorded", async () => {
		setup();
		process.env.FAKE_MODE = "leak";
		for (const harness of [
			claudeHarness(FAKE_CLAUDE),
			codexHarness(FAKE_CODEX),
		]) {
			const out = await runEval(opts({ harness, caseIds: ["t-case-a"] }));
			const [r] = out.results;
			expect(r?.status).toBe("env_leak");
			expect(r?.error).toMatch(/leaky/);
			expect(r?.scores.score).toBe(0);
			expect(r?.judge).toBeNull();
			expect(r?.judgeCostUsd).toBeNull();
		}
	}, 60_000);

	it("a failed judge fails the case instead of passing it", async () => {
		setup();
		process.env.FAKE_JUDGE_MODE = "fail";
		const out = await runEval(opts({ caseIds: ["t-case-a"] }));
		const [r] = out.results;
		expect(r?.status).toBe("ok");
		expect(r?.judge.verdict).toBeNull();
		expect(r?.judge.error).toMatch(/boom/);
		expect(r?.scores.mention).toBe(0);
		expect(r?.scores.pass).toBe(false);
	}, 60_000);

	it("harness child gets a sanitized env", async () => {
		setup();
		process.env.ANTHROPIC_API_KEY = "sk-fake-for-test";
		process.env.SEC_USER_AGENT = "should-not-leak";
		process.env.FRED_API_KEY = "should-not-leak";
		await runEval(opts({ caseIds: ["t-case-b"], judge: false }));
		const [r] = runs();
		expect(r).toBeDefined();
		const home = r?.env.HOUSEVIEW_HOME as string;
		expect(basename(home)).toBe("home");
		expect(basename(dirname(home))).toMatch(/^hv-eval-/);
		expect(dirname(dirname(home))).toBe(tmpdir());
		expect(r?.cwd).toBe(join(dirname(home), "work"));
		expect(r?.env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(r?.env.HOUSEVIEW_TOKEN).toBeUndefined();
		expect(r?.env.SEC_USER_AGENT).toBeUndefined();
		expect(r?.env.FRED_API_KEY).toBeUndefined();
	}, 60_000);

	it("a harness that throws is recorded as an error and the run goes on", async () => {
		setup();
		const real = claudeHarness(FAKE_CLAUDE);
		let calls = 0;
		const flaky: Harness = {
			name: "claude",
			version: () => real.version(),
			preflight: (m) => real.preflight(m),
			run: (r) => {
				if (++calls === 1) throw new Error("kaboom");
				return real.run(r);
			},
		};
		const out = await runEval(opts({ harness: flaky, judge: false }));
		expect(out.results.map((r) => r.status)).toEqual(["error", "ok"]);
		expect(out.results[0]?.error).toContain("kaboom");
		expect(out.results[0]?.scores.score).toBe(0);
		expect(out.header.judgeModel).toBeNull();
		expect(out.header.judgePromptSha).toBeNull();
		expect(expectValidLines(out.file).stopped).toBe("done");
		expect(leftovers()).toEqual([]);
	}, 60_000);

	it("prompt starts with the as_of date (US/Eastern); the judge sees the same", async () => {
		setup();
		const real = claudeHarness(FAKE_CLAUDE);
		const prompts: string[] = [];
		const spy: Harness = {
			name: "claude",
			version: () => real.version(),
			preflight: (m) => real.preflight(m),
			run: (r) => {
				prompts.push(r.prompt);
				return real.run(r);
			},
		};
		const judgeArgs = join(scratch, `judge-args-${n}.json`);
		process.env.FAKE_JUDGE_ARGS = judgeArgs;
		try {
			await runEval(opts({ harness: spy, caseIds: ["t-case-a"] }));
		} finally {
			delete process.env.FAKE_JUDGE_ARGS;
		}
		const want =
			"今天是 2026-08-01（美东时间）。\n\nt-case-a：组合总值是多少？";
		expect(prompts).toEqual([want]);
		const { args } = JSON.parse(readFileSync(judgeArgs, "utf8")) as {
			args: string[];
		};
		expect(args.some((a) => a.includes(want))).toBe(true);
	}, 60_000);

	it("scenarioPrompt dates in US/Eastern, not UTC", () => {
		expect(scenarioPrompt("2026-12-02T03:16:00Z", "问")).toBe(
			"今天是 2026-12-01（美东时间）。\n\n问",
		);
		expect(scenarioPrompt("2026-03-11T13:30:00Z", "问")).toBe(
			"今天是 2026-03-11（美东时间）。\n\n问",
		);
	});

	it("the daemon clock is frozen at the scenario as_of", async () => {
		setup();
		process.env.FAKE_TOOL = "portfolio_get";
		const out = await runEval(opts({ caseIds: ["t-case-a"], judge: false }));
		const raw = readFileSync(
			join(dataDir, "transcripts", out.header.runId, "t-case-a.jsonl"),
			"utf8",
		);
		// the tool_result the fake got back through the real shim and daemon
		const text = raw
			.trimEnd()
			.split("\n")
			.map(
				(l) =>
					JSON.parse(l) as {
						type: string;
						message?: {
							content?: {
								type: string;
								tool_use_id?: string;
								content?: string;
							}[];
						};
					},
			)
			.filter((e) => e.type === "user")
			.flatMap((e) => e.message?.content ?? [])
			// the houseview call's result, not the skill load's
			.find(
				(c) => c.type === "tool_result" && c.tool_use_id === "toolu_fake1",
			)?.content;
		const view = JSON.parse(text ?? "{}") as {
			asOf?: string;
			result?: { asOf?: string };
		};
		expect(view.asOf ?? view.result?.asOf).toBe(AS_OF);
	}, 60_000);

	/** Writes a one-off case with a config preset; returns a remover. */
	const presetCase = (id: string, config: string[]) => {
		const file = join(evalsDir, "cases", `${id}.yaml`);
		writeFileSync(
			file,
			[
				`id: ${id}`,
				"stories: [S25]",
				"scenario: t-baseline",
				'prompt: "我现在配了什么？"',
				"timeout_sec: 30",
				"max_turns: 5",
				"config:",
				...config.map((l) => `  ${l}`),
				"",
			].join("\n"),
		);
		return () => rmSync(file, { force: true });
	};

	/** The houseview tool_result the fake got back for its one call. */
	const fakeToolResult = (runId: string, id: string) => {
		const raw = readFileSync(
			join(dataDir, "transcripts", runId, `${id}.jsonl`),
			"utf8",
		);
		const r = raw
			.trimEnd()
			.split("\n")
			.map(
				(l) =>
					JSON.parse(l) as {
						type: string;
						message?: {
							content?: {
								type: string;
								tool_use_id?: string;
								content?: string;
								is_error?: boolean;
							}[];
						};
					},
			)
			.filter((e) => e.type === "user")
			.flatMap((e) => e.message?.content ?? [])
			.find((c) => c.type === "tool_result" && c.tool_use_id === "toolu_fake1");
		expect(r?.is_error).toBe(false);
		const v = JSON.parse(r?.content ?? "{}") as { result?: unknown };
		return { raw, view: (v.result ?? v) as Record<string, unknown> };
	};

	it("a case's config preset is in place before the daemon starts", async () => {
		setup();
		process.env.FAKE_TOOL = "config_show";
		const done = presetCase("t-case-config", [
			"rules:",
			"  items:",
			"    - id: ko-ma120",
			"      asset: KO",
			'      signal: \'close("KO") < sma(close("KO"), 120)\'',
		]);
		try {
			const out = await runEval(
				opts({ caseIds: ["t-case-config"], judge: false }),
			);
			const { view } = fakeToolResult(out.header.runId, "t-case-config");
			const rules = view.rules as { items: { id: string }[] };
			expect(rules.items.map((r) => r.id)).toEqual(["ko-ma120"]);
			expect(view.errors).toEqual([]);
			expect(leftovers()).toEqual([]);
		} finally {
			done();
		}
	}, 60_000);

	it("the case daemon never talks to Telegram, even with a bot token in the env", async () => {
		setup();
		process.env.FAKE_TOOL = "push_test";
		const token = "hv-test-secret-0123456789";
		process.env.TELEGRAM_BOT_TOKEN = token;
		const done = presetCase("t-case-push", [
			"push:",
			"  channels:",
			"    telegram:",
			"      vault_entry: telegram_bot",
			'      chat_id: "123456789"',
		]);
		try {
			const out = await runEval(
				opts({ caseIds: ["t-case-push"], judge: false }),
			);
			const { raw, view } = fakeToolResult(out.header.runId, "t-case-push");
			expect(view).toEqual({
				ok: true,
				detail: "已发出测试消息（评测环境，没有真的发到 Telegram）",
			});
			expect(raw).not.toContain(token);
		} finally {
			delete process.env.TELEGRAM_BOT_TOKEN;
			done();
		}
	}, 60_000);

	it("keep leaves the case directory in place", async () => {
		setup();
		await runEval(opts({ caseIds: ["t-case-a"], judge: false, keep: true }));
		const [r] = runs();
		const tmp = dirname(r?.env.HOUSEVIEW_HOME as string);
		try {
			expect(existsSync(join(tmp, "home", "ledger"))).toBe(true);
			expect(existsSync(join(tmp, "home", "run", "houseviewd.sock"))).toBe(
				false,
			);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}, 60_000);
});

describe("plugin mode", () => {
	it("claude with the plugin: one plugin allowed, tools normalized", async () => {
		setup();
		for (const prefix of ["", "plugin"]) {
			process.env.FAKE_PREFIX = prefix;
			const out = await runEval(opts({ caseIds: ["t-case-a"], judge: false }));
			const [r] = out.results;
			expect(r?.error).toBeUndefined();
			expectOkCase(r as CaseResult);
			expect(r?.skills).toEqual(["houseview:portfolio"]);
			expect(out.header.plugin).toBe(true);
		}
		const [first] = runs();
		const args = first?.args ?? [];
		expect(args[args.indexOf("--plugin-dir") + 1]).toBe(pluginDir());
		expect(args[args.indexOf("--tools") + 1]).toBe("Skill");
		// the MCP server is the plugin's bundle, not the dev shim
		expect(first?.mcp).toEqual(bundleCommand());
		// no Read tool: the skills' reference files come in the system prompt
		const sp = args[args.indexOf("--append-system-prompt") + 1] ?? "";
		expect(sp).toContain("评测环境没有读文件的工具");
		expect(sp).toContain("### backtest/rule-reference.md");
		expect(sp).toContain(
			readFileSync(
				join(pluginDir(), "skills/backtest/rule-reference.md"),
				"utf8",
			).trim(),
		);
	}, 60_000);

	it("claude with a second plugin is env_leak", async () => {
		setup();
		process.env.FAKE_MODE = "plugin2";
		const out = await runEval(opts({ caseIds: ["t-case-a"], judge: false }));
		expect(out.results[0]?.status).toBe("env_leak");
		expect(out.results[0]?.error).toMatch(/other-plugin/);
	}, 60_000);

	it("claude loading a non-houseview skill is env_leak", async () => {
		setup();
		process.env.FAKE_SKILL = "dataviz";
		const out = await runEval(opts({ caseIds: ["t-case-a"], judge: false }));
		expect(out.results[0]?.status).toBe("env_leak");
		expect(out.results[0]?.error).toMatch(/dataviz/);
	}, 60_000);

	it("header records plugin and pluginSha", async () => {
		setup();
		const on = await runEval(opts({ caseIds: ["t-case-a"], judge: false }));
		expect(on.header.plugin).toBe(true);
		expect(on.header.pluginSha).toMatch(/^[0-9a-f]{16}$/);
		expect(on.header.pluginSha).toBe(pluginSha());
		const off = await runEval(
			opts({ caseIds: ["t-case-a"], judge: false, plugin: false }),
		);
		expect(off.header.plugin).toBe(false);
		expect(off.header.pluginSha).toBeNull();
		expect(off.results[0]?.status).toBe("ok");
		const last = runs().at(-1)?.args ?? [];
		expect(last).not.toContain("--plugin-dir");
		expect(last).not.toContain("--append-system-prompt");
		expect(last[last.indexOf("--tools") + 1]).toBe("");
	}, 60_000);

	it("codex loads only the houseview skills", async () => {
		setup();
		const logged: string[] = [];
		const out = await runEval(
			opts({
				harness: codexHarness(FAKE_CODEX),
				caseIds: ["t-case-a"],
				judge: false,
				log: (l) => logged.push(l),
			}),
		);
		expect(logged[0]).toBe(
			"codex 评测没有 shell，技能正文通过工作目录的 AGENTS.md 预先提供",
		);
		// claude and no-plugin runs print no such banner
		const quiet: string[] = [];
		await runEval(
			opts({
				harness: codexHarness(FAKE_CODEX),
				caseIds: ["t-case-a"],
				judge: false,
				plugin: false,
				log: (l) => quiet.push(l),
			}),
		);
		expect(quiet.join("\n")).not.toContain("AGENTS.md");
		expect(runs().at(-1)?.agentsMd).toBeUndefined();
		expect(runs().at(-2)?.agentsMd).toContain("## 技能：houseview\n");
		expect(out.results[0]?.status).toBe("ok");
		expect(out.header.plugin).toBe(true);
		const [r] = runs();
		expect(r?.agentSkills).toEqual(pluginSkillNames());
		expect(r?.args).not.toContain("skills.include_instructions=false");
		expect(r?.args).toContain("skills.bundled.enabled=false");
	}, 60_000);

	it("codex aborts before any case when prompt-input lists another skill", async () => {
		setup();
		process.env.FAKE_EXTRA_SKILL = "share";
		const before = existsSync(join(evalsDir, "results"))
			? readdirSync(join(evalsDir, "results"))
			: [];
		await expect(
			runEval(opts({ harness: codexHarness(FAKE_CODEX), judge: false })),
		).rejects.toThrow(/share/);
		expect(runs()).toEqual([]);
		const after = existsSync(join(evalsDir, "results"))
			? readdirSync(join(evalsDir, "results"))
			: [];
		expect(after).toEqual(before);
		// without the plugin the skills check does not run
		const out = await runEval(
			opts({
				harness: codexHarness(FAKE_CODEX),
				judge: false,
				plugin: false,
				caseIds: ["t-case-a"],
			}),
		);
		expect(out.results[0]?.status).toBe("ok");
		expect(runs().at(-1)?.args).toContain("skills.include_instructions=false");
	}, 60_000);

	it("a houseview MCP that does not start aborts the run (codex gives no signal, PROBE F8)", async () => {
		setup();
		for (const harness of [
			codexHarness(FAKE_CODEX),
			claudeHarness(FAKE_CLAUDE),
		]) {
			await expect(
				runEval(
					opts({
						harness,
						judge: false,
						mcpServer: { command: join(scratch, "no-such-mcp"), args: [] },
					}),
				),
			).rejects.toThrow(/houseview MCP 没启动/);
		}
		expect(runs()).toEqual([]);
	}, 60_000);
});

describe("total budget", () => {
	it("a case cut by the total budget is not recorded", async () => {
		setup();
		process.env.FAKE_MODE = "over_budget";
		const logged: string[] = [];
		const out = await runEval(
			opts({ maxTotalUsd: 0.3, judge: false, log: (l) => logged.push(l) }),
		);
		expect(out.results).toEqual([]);
		expect(lines(out.file)).toHaveLength(2);
		expect(out.end.stopped).toBe("max_total_usd");
		expect(out.end.cutCase).toBe("t-case-a");
		expect(out.end.totalCostUsd).toBeGreaterThan(0);
		expect(logged.join("\n")).toContain("t-case-a");
	}, 60_000);

	it("over_budget within the case's own budget is still recorded", async () => {
		setup();
		process.env.FAKE_MODE = "over_budget";
		const out = await runEval(
			opts({ maxTotalUsd: 10, judge: false, caseIds: ["t-case-a"] }),
		);
		expect(out.results.map((r) => r.status)).toEqual(["over_budget"]);
		expect(out.end.stopped).toBe("done");
		expect(out.end.cutCase).toBeUndefined();
	}, 60_000);

	it("runEval rejects a non-positive maxTotalUsd", async () => {
		setup();
		for (const maxTotalUsd of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
			await expect(runEval(opts({ maxTotalUsd }))).rejects.toThrow(
				/maxTotalUsd/,
			);
		expect(existsSync(marker)).toBe(false);
	});
});
