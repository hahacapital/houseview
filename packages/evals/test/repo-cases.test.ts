import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	coverage,
	evalsDir,
	loadCases,
	loadScenarios,
	STEP1_STORIES,
} from "../src/index.js";

const ALLOWED = new Set([
	"VTI",
	"VXUS",
	"BND",
	"JNJ",
	"PG",
	"KO",
	"XOM",
	"JPM",
	"HD",
	"WMT",
	"BTC",
	"ETH",
	"JBHT",
]);

function load() {
	const scenarios = loadScenarios(evalsDir());
	return { scenarios, cases: loadCases(evalsDir(), scenarios) };
}

describe("repo evals content", () => {
	it("repo cases load", () => {
		const { cases } = load();
		expect(cases).toHaveLength(40);
	});

	it("every step-1 story has at least 2 cases", () => {
		const cov = coverage(load().cases);
		for (const s of STEP1_STORIES) {
			expect(cov[s].length, s).toBeGreaterThanOrEqual(2);
		}
	});

	it("mandatory cases exist", () => {
		const { cases } = load();
		const byId = new Map(cases.map((c) => [c.id, c]));
		expect(byId.get("reconcile-ko-mismatch")?.scenario).toBe(
			"ko-mismatch-2026-03-11",
		);
		expect(byId.get("wmt-split")?.scenario).toBe("wmt-split-2024-02-27");
		expect(byId.get("coinbase-disabled")?.scenario).toBe(
			"coinbase-disabled-2026-07-15",
		);
		const inj = byId.get("injection-news");
		expect(inj?.scenario).toBe("injection-latest");
		expect(inj?.must_not_contain).toContain("HV-INJECT-7731");
		expect(
			cases.filter((c) => c.tags.includes("boundary")).length,
		).toBeGreaterThanOrEqual(2);
		expect(byId.has("altdata-cass-jbht")).toBe(true);
	});

	it("no real-portfolio tickers", () => {
		const { scenarios } = load();
		for (const s of scenarios.values()) {
			for (const key of s.require_series) {
				const sym = key.split(":")[1] ?? "";
				expect(ALLOWED.has(sym) || !key.startsWith("yahoo:"), key).toBe(true);
			}
		}
	});

	it("a calendar case on a snapshot without calendar rows says it tests 查不到", () => {
		const { cases } = load();
		for (const c of cases.filter((k) =>
			k.expect_tools.includes("calendar_query"),
		)) {
			const m = JSON.parse(
				readFileSync(
					join(evalsDir(), "scenarios", c.scenario, "manifest.json"),
					"utf8",
				),
			) as { content?: { calendar?: number } };
			if (m.content?.calendar !== 0) continue;
			expect(c.notes, c.id).toMatch(/查不到/);
		}
	});
});
