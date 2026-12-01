import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteSeriesStore } from "@houseview/core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { run } from "../src/main.js";

let home: string;
let lines: string[];
const env = () => ({ HOUSEVIEW_HOME: home });
const cli = (...args: string[]) =>
	run(args, env(), (s) => {
		lines.push(s);
	});

afterEach(() => {
	vi.restoreAllMocks();
});

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "hv-cli-"));
	lines = [];
});

test("init creates the layout", async () => {
	await cli("init");
	expect(lines).toEqual([home]);
	for (const d of ["ledger/positions", "series/connectors", "mock", "vault"]) {
		expect(existsSync(join(home, d))).toBe(true);
	}
});

test("mock init copies the scenario and refuses to clobber it", async () => {
	await cli("mock", "init", "--scenario", "baseline");
	const dest = join(home, "mock", "scenario.yaml");
	expect(readFileSync(dest, "utf8")).toContain("name: baseline");
	await expect(cli("mock", "init", "--scenario", "baseline")).rejects.toThrow(
		/already exists/,
	);
	await cli("mock", "init", "--scenario", "split_2024", "--force");
	expect(readFileSync(dest, "utf8")).toContain("name: split_2024");
});

test("mock sync before mock init explains what to do", async () => {
	await cli("init");
	await expect(cli("mock", "sync")).rejects.toThrow(/mock init/);
});

test("mock sync reports sync and reconcile", async () => {
	await cli("init");
	await cli("mock", "init", "--scenario", "baseline");
	// two days of synthetic closes so the generator has prices
	const store = new SqliteSeriesStore(join(home, "series", "series.sqlite"));
	const days = ["2025-12-01", "2025-12-02", "2025-12-03", "2025-12-04"];
	store.addObservations(
		days.flatMap((d, i) =>
			["VTI", "VXUS", "BND", "JNJ", "PG", "KO", "XOM", "JPM", "HD"].map(
				(s) => ({
					seriesId: `yahoo:${s}:close_raw`,
					obsDate: d,
					availableAt: `${d}T21:00:00Z`,
					value: 100 + i,
					vintage: "",
					fetchedAt: "2025-12-05T00:00:00Z",
				}),
			),
		),
	);
	store.close();
	lines = [];
	await cli("mock", "sync", "--at", "2025-12-05T12:00:00Z");
	const r = JSON.parse(lines.join("\n"));
	expect(r.sync.accounts).toBe(3);
	expect(r.sync.stateDate).toBe("2025-12-04");
	expect(r.sync.newTransactions).toBeGreaterThan(0);
	expect(existsSync(join(home, "ledger", "transactions.jsonl"))).toBe(true);
	expect(existsSync(join(home, "ledger", "positions", "2025-12-04.json"))).toBe(
		true,
	);
});

test("series query validates as-of and prints points", async () => {
	await expect(cli("series", "query", "x")).rejects.toThrow(/no series store/);
	await cli("init");
	const store = new SqliteSeriesStore(join(home, "series", "series.sqlite"));
	store.addObservations([
		{
			seriesId: "s",
			obsDate: "2026-01-02",
			availableAt: "2026-01-02T21:00:00Z",
			value: 5,
			vintage: "",
			fetchedAt: "2026-01-03T00:00:00Z",
		},
	]);
	store.close();
	lines = [];
	await cli("series", "query", "s", "--as-of", "2026-01-03T00:00:00Z");
	expect(JSON.parse(lines.join("\n"))).toHaveLength(1);
	lines = [];
	await cli("series", "query", "s", "--as-of", "2026-01-02T00:00:00Z");
	expect(JSON.parse(lines.join("\n"))).toEqual([]);
	await expect(
		cli("series", "query", "s", "--as-of", "yesterday"),
	).rejects.toThrow();
});

test("snapshot export refuses a non-empty out dir", async () => {
	const out = mkdtempSync(join(tmpdir(), "hv-cli-out-"));
	writeFileSync(join(out, "keep"), "x");
	await expect(
		cli("snapshot", "export", "--as-of", "2026-03-12T12:00:00Z", "--out", out),
	).rejects.toThrow(/non-empty/);
	expect(readFileSync(join(out, "keep"), "utf8")).toBe("x");
});

test("bad option values are rejected", async () => {
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	await expect(cli("mock", "init", "--scenario", "nope")).rejects.toThrow();
	await expect(
		cli("series", "fetch", "--since", "last-week"),
	).rejects.toThrow();
});

test("subprocess smoke: tsx main.ts init", () => {
	const r = spawnSync(
		join(import.meta.dirname, "../../../node_modules/.bin/tsx"),
		[join(import.meta.dirname, "../src/main.ts"), "init"],
		{ env: { ...process.env, HOUSEVIEW_HOME: home }, encoding: "utf8" },
	);
	expect(r.status).toBe(0);
	expect(r.stdout.trim()).toBe(home);
	expect(existsSync(join(home, "ledger/positions"))).toBe(true);
});
