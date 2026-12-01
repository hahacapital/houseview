import { describe, expect, it } from "vitest";
import {
	TOOL_SPECS,
	toolJsonSchema,
	zCalendarEvent,
	zNewsItem,
} from "../src/index.js";

function spec(name: string) {
	const s = TOOL_SPECS.find((t) => t.name === name);
	if (!s) throw new Error(name);
	return s;
}

describe("tool specs", () => {
	it("has exactly the 10 tools", () => {
		const names = TOOL_SPECS.map((t) => t.name);
		expect([...names].sort()).toEqual(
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
