import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startDaemon } from "@houseview/core";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import {
	GOLDEN_RULE,
	GOLDEN_TOTAL_RETURN,
	makeFixture,
} from "../../core/test/support/golden-series.js";
import {
	offlineEnv,
	REAL_ENGINE,
	requireRealEngine,
} from "../../core/test/support/real-engine.js";
import { run } from "../src/main.js";

const main = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"src",
	"main.ts",
);
let home: string;

function hv(...args: string[]) {
	const r = spawnSync(
		process.execPath,
		[...process.execArgv, "--import", "tsx", main, ...args],
		{
			env: { ...offlineEnv(), HOUSEVIEW_HOME: home },
			encoding: "utf8",
			timeout: 90_000,
		},
	);
	return { code: r.status, out: r.stdout, err: r.stderr };
}

// YAML for the golden rule, with a threshold parameter for the sweep.
const yamlOf = (signal: string, params = "") =>
	`asset: ${GOLDEN_RULE.asset}
signal: '${signal}'
costs: {fee_bps: 10, slippage_bps: 10}
period: {start: 2026-01-05, end: 2026-01-16}
${params}`;

describe.skipIf(REAL_ENGINE.skip)("backtest CLI on a real daemon", () => {
	beforeAll(() => {
		requireRealEngine();
		home = mkdtempSync(join(tmpdir(), "hv-btcli-"));
		makeFixture(home);
		writeFileSync(join(home, "golden.yaml"), yamlOf(GOLDEN_RULE.signal));
		writeFileSync(
			join(home, "sweep.yaml"),
			yamlOf('series("test:sig") > {t}', "params: {t: 0.5}"),
		);
		writeFileSync(join(home, "list.yaml"), "- a\n- b\n");
		writeFileSync(join(home, "bad.yaml"), "a: [unclosed\n");
	});

	afterAll(() => {
		try {
			const pid = Number(
				readFileSync(join(home, "run", "houseviewd.lock"), "utf8"),
			);
			if (pid > 0) process.kill(pid, "SIGKILL");
		} catch {
			/* already stopped */
		}
		if (home) rmSync(home, { recursive: true, force: true });
	});

	test("run and sweep through the daemon", { timeout: 240_000 }, () => {
		const noDaemon = hv("backtest", "run", "--rule", join(home, "golden.yaml"));
		expect(noDaemon.code).toBe(1);
		expect(noDaemon.err).not.toBe("");

		const start = hv("daemon", "start");
		expect(start.code, start.err).toBe(0);
		try {
			const run = hv("backtest", "run", "--rule", join(home, "golden.yaml"));
			expect(run.code, run.err).toBe(0);
			const r = JSON.parse(run.out);
			expect(r.metrics.total_return.value).toBe(GOLDEN_TOTAL_RETURN);
			expect(r.runId).toMatch(/^[0-9a-f]{16}$/);

			const sweep = hv(
				"backtest",
				"sweep",
				"--rule",
				join(home, "sweep.yaml"),
				"--grid",
				'{"t":[0.5,1.5]}',
				"--train-end",
				"2026-01-09",
			);
			expect(sweep.code, sweep.err).toBe(0);
			expect(JSON.parse(sweep.out).rows).toHaveLength(2);

			const sweepArgs = (grid: string, end: string) => [
				"backtest",
				"sweep",
				"--rule",
				join(home, "sweep.yaml"),
				"--grid",
				grid,
				"--train-end",
				end,
			];
			const badEnd = hv(...sweepArgs('{"t":[0.5]}', "nope"));
			expect(badEnd.code).toBe(1);
			expect(badEnd.err).toBe("error: --train-end must be YYYY-MM-DD\n");
			const badGrid = hv(...sweepArgs("{oops", "2026-01-09"));
			expect(badGrid.code).toBe(1);
			expect(badGrid.err).toBe("error: --grid is not valid JSON\n");

			for (const f of ["list.yaml", "bad.yaml"]) {
				const bad = hv("backtest", "run", "--rule", join(home, f));
				expect(bad.code).toBe(1);
				expect(bad.err).toMatch(/^error: /);
				expect(bad.err).not.toMatch(/\n\s+at /);
			}
		} finally {
			hv("daemon", "stop");
		}
	});
});

describe("engine-backed tools through the CLI rpc client", () => {
	const FAKE = fileURLToPath(
		new URL("../../core/test/support/fake-engine.mjs", import.meta.url),
	);
	let h: string;
	const ruleYaml = (start: string) =>
		`asset: TST\nsignal: '1 > 0'\nperiod: {start: ${start}, end: 2026-01-16}\n`;
	beforeAll(() => {
		h = mkdtempSync(join(tmpdir(), "hv-btto-"));
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(() => rmSync(h, { recursive: true, force: true }));

	test("tool call and backtest run wait past the 10 s rpc default", async () => {
		const d = await startDaemon({
			home: h,
			dataengineCommand: [
				process.execPath,
				FAKE,
				"--backtest",
				"--delay=11000",
			],
		});
		try {
			const file = join(h, "rule.yaml");
			writeFileSync(file, ruleYaml("2026-01-05"));
			const env = { HOUSEVIEW_HOME: h };
			const a: string[] = [];
			const b: string[] = [];
			const args = JSON.stringify({
				rule: {
					asset: "TST",
					signal: "1 > 0",
					period: { start: "2026-01-06", end: "2026-01-16" },
				},
			});
			const t0 = Date.now();
			await Promise.all([
				run(["backtest", "run", "--rule", file], env, (s) => a.push(s)),
				run(["tool", "call", "backtest_run", "--args", args], env, (s) =>
					b.push(s),
				),
			]);
			expect(Date.now() - t0).toBeGreaterThan(10_000);
			for (const out of [a, b])
				expect(JSON.parse(out.join("\n")).runId).toMatch(/^[0-9a-f]{16}$/);
		} finally {
			await d.close();
		}
	}, 120_000); // two 11 s engine calls, one at a time, plus start-up under load

	test("an engine timeout exits 1 with -32003 DataEngine 不可用：超时", async () => {
		const d = await startDaemon({
			home: h,
			dataengineCommand: [process.execPath, FAKE], // never answers backtest_run
			dataengineTimeouts: { timeoutMs: 200 },
		});
		try {
			const file = join(h, "rule2.yaml");
			writeFileSync(file, ruleYaml("2026-01-07"));
			const err: string[] = [];
			vi.spyOn(process.stderr, "write").mockImplementation((s) => {
				err.push(String(s));
				return true;
			});
			vi.spyOn(process, "exit").mockImplementation((c) => {
				throw new Error(`exit ${c}`);
			});
			await expect(
				run(
					["backtest", "run", "--rule", file],
					{ HOUSEVIEW_HOME: h },
					() => {},
				),
			).rejects.toThrow("exit 1");
			expect(err.join("")).toBe("error -32003: DataEngine 不可用：超时\n");
		} finally {
			await d.close();
		}
	});
});
