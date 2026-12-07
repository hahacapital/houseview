import { describe, expect, it } from "vitest";
import {
	ALL_TOOL_SPECS,
	findToolSpec,
	isMainOnlyScope,
	MAIN_ONLY_SCOPES,
	READ_ONLY_TOOLS,
	TOKEN_SCOPES,
	TOOL_SPECS,
	TOOLS_NEEDING_CONFIRM,
	toolAnnotations,
	toolJsonSchema,
	toolListEntry,
	zCalendarEvent,
	zNewsItem,
	zScope,
} from "../src/index.js";
import { BACKTEST_TOOLS } from "../src/tools/backtest.js";
import { READ_TOOLS } from "../src/tools/read.js";

function spec(name: string) {
	const s = TOOL_SPECS.find((t) => t.name === name);
	if (!s) throw new Error(name);
	return s;
}

describe("tool specs", () => {
	it("has exactly the 29 tools", () => {
		const names = TOOL_SPECS.map((t) => t.name);
		expect([...names].sort()).toEqual(
			[
				"backtest_run",
				"backtest_sweep",
				"calendar_query",
				"config_apply",
				"config_history",
				"config_propose",
				"config_show",
				"conclusion_record",
				"config_undo",
				"connector_propose",
				"connector_test",
				"news_query",
				"portfolio_changes",
				"portfolio_get",
				"push_test",
				"reconcile_status",
				"research_append",
				"runs_list",
				"series_query",
				"series_search",
				"spend_summary",
				"transactions_query",
				"vault_delete",
				"vault_input_link",
				"vault_list",
				"vault_view_link",
				"workflow_answer",
				"workflow_start",
				"workflow_wait",
			].sort(),
		);
		expect(new Set(names).size).toBe(names.length);
	});
	it("backtest tools are in the backtest scope and warn they are not advice", () => {
		for (const n of ["backtest_run", "backtest_sweep"]) {
			expect(spec(n).scope).toBe("backtest");
			expect(spec(n).description).toContain("不是投资建议");
		}
		const run = spec("backtest_run").input.parse({
			rule: {
				asset: "X",
				signal: "1 > 0",
				period: { start: "2026-01-01", end: "2026-02-01" },
			},
		}) as { rule: { costs: unknown } };
		expect(run.rule.costs).toEqual({ fee_bps: 1, slippage_bps: 5 });
		expect(spec("backtest_run").input.safeParse({ rule: {} }).success).toBe(
			false,
		);
		expect(
			(toolJsonSchema(spec("backtest_sweep")) as { required?: string[] })
				.required,
		).toEqual(expect.arrayContaining(["rule", "grid", "split"]));
	});
	it("json schemas are objects", () => {
		for (const t of TOOL_SPECS)
			expect(toolJsonSchema(t)).toMatchObject({ type: "object" });
	});
	it("input json schema leaves defaulted fields optional", () => {
		const req = (n: string) =>
			(toolJsonSchema(spec(n)) as { required?: string[] }).required ?? [];
		expect(req("transactions_query")).not.toContain("limit");
		expect(req("news_query")).not.toContain("limit");
		expect(req("news_query")).toContain("since");
		expect(req("series_query")).toContain("ids");
	});
	it("limits are enforced", () => {
		const tq = spec("transactions_query");
		expect(tq.input.safeParse({ limit: 5000 }).success).toBe(false);
		expect(tq.input.parse({}).limit).toBe(200);
		const nq = spec("news_query");
		expect(nq.input.safeParse({}).success).toBe(false);
		expect(nq.input.parse({ since: "2026-01-01T00:00:00Z" }).limit).toBe(50);
		expect(nq.description).toContain("不可信");
	});
	it("event schemas", () => {
		const base = {
			id: "1",
			source: "s",
			availableAt: "2026-01-01T00:00:00Z",
			fetchedAt: "2026-01-01T00:00:00Z",
		};
		expect(
			zNewsItem.safeParse({
				...base,
				symbols: [],
				title: "t",
				summary: "",
				url: "u",
				publishedAt: "2026-01-01T00:00:00Z",
			}).success,
		).toBe(true);
		expect(
			zCalendarEvent.safeParse({
				...base,
				symbol: "X",
				kind: "earnings",
				eventDate: "2026-01-02",
				timeOfDay: "pre",
				fiscalPeriod: null,
				epsForecast: null,
			}).success,
		).toBe(true);
	});
});

describe("tool groups", () => {
	it("mainOnly is set exactly on tools in a main-only group", () => {
		for (const t of ALL_TOOL_SPECS)
			expect(!!t.mainOnly, t.name).toBe(isMainOnlyScope(t.scope));
	});
	it("names are unique across every group", () => {
		const names = ALL_TOOL_SPECS.map((t) => t.name);
		expect(new Set(names).size).toBe(names.length);
	});
	it("confirmation tools are exactly config_apply, config_undo, vault_delete", () => {
		expect([...TOOLS_NEEDING_CONFIRM()].sort()).toEqual([
			"config_apply",
			"config_undo",
			"vault_delete",
		]);
	});
	it("placeholders are registered but not offered", () => {
		expect(findToolSpec("vault_delete")?.placeholder).toBeUndefined();
		expect(TOOL_SPECS.some((t) => t.placeholder)).toBe(false);
		expect(TOOL_SPECS.every((t) => ALL_TOOL_SPECS.includes(t))).toBe(true);
	});
	it("read-only tools are exactly the read and backtest groups", () => {
		// Codex runs these without asking (readOnlyHint). Adding a tool here is a
		// decision, not a side effect: it must only read data.
		const group = [...READ_TOOLS, ...BACKTEST_TOOLS].map((t) => t.name);
		expect(READ_ONLY_TOOLS()).toEqual(group);
		expect([...group].sort()).toEqual(
			[
				"backtest_run",
				"backtest_sweep",
				"calendar_query",
				"news_query",
				"portfolio_changes",
				"portfolio_get",
				"reconcile_status",
				"series_query",
				"series_search",
				"transactions_query",
			].sort(),
		);
		for (const t of ALL_TOOL_SPECS.filter((t) => t.readOnly)) {
			expect(t.mainOnly, t.name).toBeFalsy();
			expect(t.confirm, t.name).toBeFalsy();
			expect(TOKEN_SCOPES, t.name).toContain(t.scope);
			expect(t.scope, t.name).not.toBe("records");
		}
	});
	it("tools/list entries mark only read-only tools", () => {
		for (const t of ALL_TOOL_SPECS) {
			const entry = toolListEntry(t);
			expect(entry.inputSchema).toEqual(toolJsonSchema(t));
			if (t.readOnly) {
				expect(entry.annotations, t.name).toEqual({ readOnlyHint: true });
			} else {
				// No annotations at all: Codex then treats the tool as possibly
				// destructive and asks (or refuses under approval_policy=never).
				expect(entry, t.name).not.toHaveProperty("annotations");
				expect(toolAnnotations(t), t.name).toBeUndefined();
			}
		}
	});
	it("main-only and token scopes split the scope enum", () => {
		expect([...MAIN_ONLY_SCOPES].sort()).toEqual(
			["config", "connectors", "runs", "vault"].sort(),
		);
		expect([...TOKEN_SCOPES, ...MAIN_ONLY_SCOPES].sort()).toEqual(
			[...zScope.options].sort(),
		);
		expect(TOKEN_SCOPES).toContain("records");
		expect(TOKEN_SCOPES).not.toContain("config");
	});
});
