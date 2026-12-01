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
	it("has exactly the 8 tools", () => {
		const names = TOOL_SPECS.map((t) => t.name);
		expect([...names].sort()).toEqual(
			[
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
