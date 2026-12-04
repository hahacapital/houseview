import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigStore } from "@houseview/core";
import { DateTime } from "luxon";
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
	writeCaseConfig,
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
			caseYaml("first-case", "expect_tools: [no_such_tool]\n"),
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

const PRESET = `config:
  schedules:
    timezone: Asia/Shanghai
    items:
      - id: daily-brief
        kind: brief
        cron: "0 8 * * *"
  rules:
    items:
      - id: btc-drop-8
        asset: BTC
        signal: 'pct_change(close("BTC"), 1) < -0.08'
  push:
    channels:
      telegram:
        vault_entry: telegram_bot
        chat_id: "123456789"
`;

describe("case config presets", () => {
	it("loads a preset, validated and with defaults filled in", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put("cases/first-case.yaml", caseYaml("first-case", PRESET));
		const [c] = load();
		expect(c?.config?.schedules?.items[0]?.catchup_minutes).toBe(120);
		expect(c?.config?.rules?.items[0]?.notify).toBe("flip");
		expect(c?.config?.push?.channels.telegram?.chat_id).toBe("123456789");
		expect(c?.config?.limits).toBeUndefined();
	});

	it("no preset means no config", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put("cases/first-case.yaml", caseYaml("first-case"));
		expect(load()[0]?.config).toBeUndefined();
	});

	it("rejects an invalid preset", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put(
			"cases/first-case.yaml",
			caseYaml("first-case", PRESET.replace('"0 8 * * *"', '"0 8 * *"')),
		);
		const e = err(load);
		expect(e.message.startsWith("cases/first-case.yaml: ")).toBe(true);
		expect(e.message).toContain("config.schedules.items.0.cron");
	});

	it("only schedules, rules, push and limits can be preset", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put(
			"cases/first-case.yaml",
			caseYaml("first-case", "config:\n  sources:\n    fred: [UNRATE]\n"),
		);
		expect(err(load).message).toContain("sources");
	});
});

describe("writeCaseConfig", () => {
	it("writes the preset as applied changes the daemon will not see as hand edits", () => {
		put("scenarios/base-one/scenario.yaml", SCENARIO);
		put(
			"cases/first-case.yaml",
			caseYaml("first-case", `${PRESET}  limits:\n    monthly_usd: 20\n`),
		);
		const c = load()[0] as Case;
		const home = join(dir, "home");
		mkdirSync(home);
		const at = DateTime.fromISO("2024-06-02T23:55:00Z", { zone: "utc" });
		writeCaseConfig(home, c.config ?? {}, at);

		for (const f of ["schedules", "rules", "push", "limits"])
			expect(existsSync(join(home, "config", `${f}.yaml`)), f).toBe(true);
		expect(existsSync(join(home, "config", "sources.yaml"))).toBe(false);
		const changes = () =>
			readFileSync(join(home, "config", "changes.jsonl"), "utf8")
				.trimEnd()
				.split("\n")
				.map((l) => JSON.parse(l) as Record<string, unknown>);
		const before = changes();
		// one applied change per file, in a fixed order, the last one undoable first
		expect(before.map((r) => r.file)).toEqual([
			"schedules",
			"rules",
			"push",
			"limits",
		]);
		for (const r of before) {
			expect(r.source).toBe("proposal");
			expect(r.at).toBe("2024-06-02T23:55:00Z");
		}

		// what the daemon does at start: nothing new to record, nothing invalid
		const store = new ConfigStore(home, () => at);
		const { config, errors } = store.load();
		expect(errors).toEqual([]);
		expect(changes()).toHaveLength(before.length);
		expect(config.schedules.timezone).toBe("Asia/Shanghai");
		expect(config.rules.items.map((r) => r.id)).toEqual(["btc-drop-8"]);
		expect(config.limits.monthly_usd).toBe(20);
		expect(config.limits.per_run_usd).toBe(1);
	});

	it("an empty preset writes nothing", () => {
		const home = join(dir, "home");
		mkdirSync(home);
		writeCaseConfig(home, {}, DateTime.utc());
		expect(existsSync(join(home, "config"))).toBe(false);
	});
});
