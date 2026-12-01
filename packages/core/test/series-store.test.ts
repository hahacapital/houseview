import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Observation, Point, SeriesMeta } from "@houseview/protocol";
import Database from "better-sqlite3";
import { describe, expect, test } from "vitest";
import { findSql, SqliteSeriesStore } from "../src/store/series.js";

const CONFORMANCE = fileURLToPath(
	new URL("../../../dataengine/tests/conformance/as_of.json", import.meta.url),
);
interface Case {
	name: string;
	rows: Observation[];
	query: { ids: string[]; asOf: string; start?: string; end?: string };
	expect: Record<string, Point[]>;
}
const cases: Case[] = JSON.parse(readFileSync(CONFORMANCE, "utf8"));

const obs: Observation = {
	seriesId: "cpi",
	obsDate: "2024-01-01",
	availableAt: "2024-01-10T13:30:00Z",
	value: 1,
	vintage: "",
	fetchedAt: "2024-01-10T13:30:00Z",
};
const meta: SeriesMeta = {
	id: "US.CPI",
	name: "Consumer Price Index",
	source: "fred",
	unit: "index",
	freq: "M",
	connectorHash: "",
	license: "",
};

describe("conformance", () => {
	test("covers the required groups", () => {
		expect(cases.length).toBeGreaterThanOrEqual(5);
	});
	test.each(cases)("conformance: $name", ({ rows, query, expect: want }) => {
		const s = new SqliteSeriesStore(":memory:");
		s.addObservations(rows);
		expect(s.query(query.ids, query.asOf, query.start, query.end)).toEqual(
			want,
		);
	});
});

describe("SqliteSeriesStore", () => {
	test("duplicate insert ignored", () => {
		const s = new SqliteSeriesStore(":memory:");
		expect(s.addObservations([obs])).toBe(1);
		expect(s.addObservations([obs])).toBe(0);
	});
	test("upsert and getMeta round-trip", () => {
		const s = new SqliteSeriesStore(":memory:");
		expect(s.getMeta("US.CPI")).toBeNull();
		s.upsertSeries({ ...meta, releaseLag: "P10D" });
		expect(s.getMeta("US.CPI")).toEqual({ ...meta, releaseLag: "P10D" });
		s.upsertSeries({ ...meta, name: "CPI v2" });
		expect(s.getMeta("US.CPI")?.name).toBe("CPI v2");
	});
	test("search matches id or name case-insensitively", () => {
		const s = new SqliteSeriesStore(":memory:");
		s.upsertSeries(meta);
		s.upsertSeries({ ...meta, id: "X.OTHER", name: "Other" });
		expect(s.search("cpi").map((m) => m.id)).toEqual(["US.CPI"]);
		expect(s.search("consumer").map((m) => m.id)).toEqual(["US.CPI"]);
		expect(s.search("%")).toEqual([]);
	});
	test("rejects non-canonical timestamps and dates", () => {
		const s = new SqliteSeriesStore(":memory:");
		expect(() =>
			s.addObservations([{ ...obs, availableAt: "2024-01-10T13:30:00.5Z" }]),
		).toThrow();
		expect(() =>
			s.addObservations([{ ...obs, fetchedAt: "2024-01-10 13:30:00" }]),
		).toThrow();
		expect(() =>
			s.addObservations([{ ...obs, obsDate: "2024-1-1" }]),
		).toThrow();
		expect(s.query(["cpi"], "2030-01-01T00:00:00Z").cpi).toEqual([]);
	});
	test("rejects invalid query arguments", () => {
		const s = new SqliteSeriesStore(":memory:");
		expect(() => s.query(["cpi"], "2024-01-10")).toThrow();
		expect(() => s.query(["cpi"], "2024-01-10T00:00:00Z", "bad")).toThrow();
		expect(() =>
			s.query(["cpi"], "2024-01-10T00:00:00Z", undefined, "2024/01/01"),
		).toThrow();
	});
	test("readonly store refuses writes", () => {
		const path = join(mkdtempSync(join(tmpdir(), "hv-")), "s.db");
		const w = new SqliteSeriesStore(path);
		w.addObservations([obs]);
		w.close();
		const r = new SqliteSeriesStore(path, { readonly: true });
		expect(() => r.addObservations([{ ...obs, vintage: "x" }])).toThrow();
		expect(r.query(["cpi"], "2025-01-01T00:00:00Z").cpi).toHaveLength(1);
	});
});

describe("shared schema file", () => {
	test("schema_series.sql applied first, then the store writes and reads as before", () => {
		const path = join(mkdtempSync(join(tmpdir(), "hv-schema-")), "s.sqlite");
		const db = new Database(path);
		db.exec(readFileSync(findSql("schema_series.sql"), "utf8"));
		db.close();
		const s = new SqliteSeriesStore(path);
		s.upsertSeries(meta);
		expect(s.addObservations([{ ...obs, seriesId: "US.CPI" }])).toBe(1);
		expect(
			s
				.query(["US.CPI"], "2024-02-01T00:00:00Z")
				["US.CPI"]?.map((p) => p.value),
		).toEqual([1]);
		s.close();
	});
});
