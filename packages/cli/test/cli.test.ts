import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	EventStore,
	PartialFetchError,
	SqliteSeriesStore,
	StateStore,
	startDaemon,
} from "@houseview/core";
import { DateTime } from "luxon";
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

const EQ = ["VTI", "VXUS", "BND", "JNJ", "PG", "KO", "XOM", "JPM", "HD"];
const CR = ["BTC", "ETH"];

/**
 * Synthetic closes for every baseline symbol: equities on weekdays
 * 2025-12-01..05, crypto on every day 2025-12-01..06 (visible at the next
 * UTC midnight, like Coinbase).
 */
function seedCloses(): void {
	const store = new SqliteSeriesStore(join(home, "series", "series.sqlite"));
	const days = [
		"2025-12-01",
		"2025-12-02",
		"2025-12-03",
		"2025-12-04",
		"2025-12-05",
	];
	const idOf = (s: string) =>
		CR.includes(s) ? `coinbase:${s}-USD:close` : `yahoo:${s}:close_raw`;
	for (const s of [...EQ, ...CR]) {
		store.upsertSeries({
			id: idOf(s),
			name: s,
			source: CR.includes(s) ? "coinbase" : "yahoo",
			unit: "USD",
			freq: "D",
			connectorHash: "",
			license: "",
		});
	}
	store.addObservations([
		...days.flatMap((d, i) =>
			EQ.map((s) => ({
				seriesId: idOf(s),
				obsDate: d,
				availableAt: `${d}T21:00:00Z`,
				value: 100 + i,
				vintage: "",
				fetchedAt: "2025-12-07T00:00:00Z",
			})),
		),
		...[...days, "2025-12-06"].flatMap((d, i) =>
			CR.map((s) => ({
				seriesId: idOf(s),
				obsDate: d,
				availableAt: `${d.slice(0, 8)}${String(Number(d.slice(8)) + 1).padStart(2, "0")}T00:00:00Z`,
				value: (s === "BTC" ? 90000 : 3000) + i,
				vintage: "",
				fetchedAt: "2025-12-08T00:00:00Z",
			})),
		),
	]);
	store.close();
}

test("mock sync reports sync and reconcile", async () => {
	await cli("init");
	await cli("mock", "init", "--scenario", "baseline");
	seedCloses();
	lines = [];
	await cli("mock", "sync", "--at", "2025-12-05T12:00:00Z");
	const r1 = JSON.parse(lines.join("\n"));
	expect(r1.sync.accounts).toBe(3);
	expect(r1.sync.stateDate).toBe("2025-12-04");
	expect(r1.sync.newTransactions).toBeGreaterThan(0);
	expect(r1.reconcile.baseline).toBeNull();
	expect(r1.reconcile.issues.map((i: { kind: string }) => i.kind)).toEqual([
		"no_baseline",
		"no_baseline",
		"no_baseline",
	]);
	expect(
		existsSync(join(home, "ledger", "positions", "2025-12-04.jsonl")),
	).toBe(true);

	lines = [];
	await cli("mock", "sync", "--at", "2025-12-06T12:00:00Z");
	const r2 = JSON.parse(lines.join("\n"));
	expect(r2.sync.stateDate).toBe("2025-12-05");
	expect(r2.reconcile.target).toBe("2025-12-05");
	expect(r2.reconcile.baseline).toBe("2025-12-04");
	expect(r2.reconcile.issues).toEqual([]);
	expect(
		readFileSync(join(home, "ledger", "reconcile.jsonl"), "utf8")
			.trim()
			.split("\n"),
	).toHaveLength(2);
});

test("mock sync refuses until the latest closes are in the series store", async () => {
	await cli("init");
	await cli("mock", "init", "--scenario", "baseline");
	seedCloses();
	// Tue 07:00 ET: stateDate is Mon 2025-12-08, which has no equity close
	await expect(
		cli("mock", "sync", "--at", "2025-12-09T12:00:00Z"),
	).rejects.toThrow(/2025-12-08.*houseview series fetch/s);
	// Mon 07:00 ET: equities fall back to Fri 12-05 (present), but the
	// 2025-12-07 crypto close (previous UTC day) is missing
	await expect(
		cli("mock", "sync", "--at", "2025-12-08T12:00:00Z"),
	).rejects.toThrow(/crypto.*2025-12-07/s);
	expect(existsSync(join(home, "ledger", "accounts.json"))).toBe(false);
	// Sun: equities use Fri 12-05, crypto uses Sat 12-06; both present
	lines = [];
	await cli("mock", "sync", "--at", "2025-12-07T12:00:00Z");
	expect(JSON.parse(lines.join("\n")).sync.stateDate).toBe("2025-12-06");
});

test("while the daemon runs, mock sync runs as a daemon job with the same output", async () => {
	const prepare = async () => {
		await cli("init");
		await cli("mock", "init", "--scenario", "baseline");
		seedCloses();
		lines = [];
	};
	await prepare();
	await cli("mock", "sync", "--at", "2025-12-05T12:00:00Z");
	const direct = lines.join("\n");

	home = mkdtempSync(join(tmpdir(), "hv-cli-"));
	await prepare();
	const d = await startDaemon({
		home,
		services: { vault: undefined, web: undefined },
	});
	try {
		await cli("mock", "sync", "--at", "2025-12-05T12:00:00Z");
		expect(lines.join("\n")).toBe(direct);
		// The refusal comes back through the daemon unchanged.
		await expect(
			cli("mock", "sync", "--at", "2025-12-09T12:00:00Z"),
		).rejects.toThrow(/2025-12-08.*houseview series fetch/s);
	} finally {
		await d.close();
	}
	const st = new StateStore(join(home, "state", "state.sqlite"), () =>
		DateTime.utc(),
	);
	try {
		// (the startup self-check's own job aside)
		expect(
			st
				.listJobs()
				.filter((j) => j.kind !== "selfcheck")
				.map((j) => [j.kind, j.status]),
		).toEqual([
			["sync.mock", "succeeded"],
			["sync.mock", "failed"],
		]);
	} finally {
		st.close();
	}
});

test("snapshot export writes a manifest and refuses a second run", async () => {
	await cli("init");
	seedCloses();
	const out = join(mkdtempSync(join(tmpdir(), "hv-cli-snap-")), "snap");
	lines = [];
	await cli(
		"snapshot",
		"export",
		"--as-of",
		"2025-12-06T12:00:00Z",
		"--out",
		out,
	);
	const m = JSON.parse(lines.join("\n"));
	expect(m.scenario).toBe("baseline");
	expect(m.asOf).toBe("2025-12-06T12:00:00Z");
	expect(m.seriesCount).toBe(EQ.length + CR.length);
	expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"))).toEqual(
		m,
	);
	expect(existsSync(join(out, "home", "ledger", "transactions.jsonl"))).toBe(
		true,
	);
	await expect(
		cli("snapshot", "export", "--as-of", "2025-12-06T12:00:00Z", "--out", out),
	).rejects.toThrow(/non-empty/);
});

test("snapshot export defaults to the mock scenario copy", async () => {
	await cli("init");
	await cli("mock", "init", "--scenario", "baseline");
	const file = join(home, "mock", "scenario.yaml");
	writeFileSync(
		file,
		readFileSync(file, "utf8").replace("name: baseline", "name: my_trial"),
	);
	seedCloses();
	const out = join(mkdtempSync(join(tmpdir(), "hv-cli-snap-")), "snap");
	lines = [];
	await cli(
		"snapshot",
		"export",
		"--as-of",
		"2025-12-06T12:00:00Z",
		"--out",
		out,
	);
	const m = JSON.parse(lines.join("\n"));
	expect(m.scenario).toBe("my_trial");
	expect(m.scenarioSha256).toBe(
		createHash("sha256").update(readFileSync(file)).digest("hex"),
	);
});

test("series fetch reports a failing connector and fails", async () => {
	const failing = () => [
		{
			id: "boom",
			series: () => [],
			fetch: async () => {
				throw new Error("network down");
			},
			normalize: () => [],
			test: async () => ({ ok: false, detail: "" }),
		},
	];
	await expect(
		run(
			["series", "fetch", "--since", "2025-12-01"],
			env(),
			(s) => lines.push(s),
			{
				connectors: failing,
			},
		),
	).rejects.toThrow(/boom \(network down\)/);
	expect(JSON.parse(lines.join("\n"))).toEqual([
		{ connector: "boom", error: "network down" },
	]);
});

test("series fetch rejects a bad --symbols value", async () => {
	let called = false;
	const spy = () => {
		called = true;
		return [];
	};
	await expect(
		run(
			["series", "fetch", "--since", "2025-12-01", "--symbols", "jbht;rm"],
			env(),
			(s) => lines.push(s),
			{ connectors: spy },
		),
	).rejects.toThrow(/--symbols/);
	await expect(
		run(
			["series", "fetch", "--since", "2025-12-01", "--fred", "bad id"],
			env(),
			(s) => lines.push(s),
			{ connectors: spy },
		),
	).rejects.toThrow(/--fred/);
	expect(called).toBe(false);
});

test("series fetch keeps a partial connector's rows and still fails", async () => {
	const partial = () => [
		{
			id: "part",
			series: () => [
				{
					id: "s",
					name: "s",
					source: "t",
					unit: "",
					freq: "D" as const,
					connectorHash: "",
					license: "",
				},
			],
			fetch: async () => {
				throw new PartialFetchError("BAD: down", [{}]);
			},
			normalize: () => [
				{
					seriesId: "s",
					obsDate: "2025-12-01",
					availableAt: "2025-12-01T21:00:00Z",
					value: 1,
					vintage: "",
					fetchedAt: "2025-12-02T00:00:00Z",
				},
			],
			test: async () => ({ ok: false, detail: "" }),
		},
	];
	await expect(
		run(
			["series", "fetch", "--since", "2025-12-01"],
			env(),
			(s) => lines.push(s),
			{ connectors: partial },
		),
	).rejects.toThrow(/part \(BAD: down\)/);
	expect(JSON.parse(lines.join("\n"))).toEqual([
		{ connector: "part", added: 1, error: "BAD: down" },
	]);
});

test("an empty HOUSEVIEW_HOME is an error, never the real home", async () => {
	await expect(run(["init"], { HOUSEVIEW_HOME: "" }, () => {})).rejects.toThrow(
		/empty/,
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

// tsx transpiles the whole CLI on start: seconds under load. Only a hang should hit these.
test("subprocess smoke: tsx main.ts init", { timeout: 60_000 }, () => {
	const r = spawnSync(
		join(import.meta.dirname, "../../../node_modules/.bin/tsx"),
		[join(import.meta.dirname, "../src/main.ts"), "init"],
		{
			env: { ...process.env, HOUSEVIEW_HOME: home },
			encoding: "utf8",
			timeout: 50_000,
		},
	);
	expect(r.status).toBe(0);
	expect(r.stdout.trim()).toBe(home);
	expect(existsSync(join(home, "ledger/positions"))).toBe(true);
});

const fakeEvents =
	(calls: unknown[][] = []) =>
	() => [
		{
			id: "fake_news",
			kind: "news" as const,
			fetch: async (since: string, until?: string) => {
				calls.push(["news", since, until]);
				return [{}];
			},
			normalize: (_r: unknown[], fetchedAt: string) => ({
				news: [
					{
						id: "fake:1",
						source: "fake",
						symbols: ["JNJ"],
						title: "t",
						summary: "s",
						url: "http://x",
						publishedAt: "2025-12-01T10:00:00Z",
						availableAt: "2025-12-01T10:00:00Z",
						fetchedAt,
					},
				],
				calendar: [],
			}),
			test: async () => ({ ok: true, detail: "" }),
		},
		{
			id: "fake_cal",
			kind: "calendar" as const,
			fetch: async (since: string, until?: string) => {
				calls.push(["calendar", since, until]);
				return [{}];
			},
			normalize: (_r: unknown[], fetchedAt: string) => ({
				news: [],
				calendar: [
					{
						id: "fake:c1",
						source: "fake",
						symbol: "JNJ",
						kind: "earnings" as const,
						eventDate: "2025-12-10",
						timeOfDay: "pre" as const,
						fiscalPeriod: null,
						epsForecast: null,
						availableAt: fetchedAt,
						fetchedAt,
					},
					{
						id: "fake:c2",
						source: "fake",
						symbol: "KO",
						kind: "earnings" as const,
						eventDate: "2025-12-11",
						timeOfDay: "post" as const,
						fiscalPeriod: null,
						epsForecast: null,
						availableAt: fetchedAt,
						fetchedAt,
					},
				],
			}),
			test: async () => ({ ok: true, detail: "" }),
		},
	];

test("news fetch runs only news connectors and reports the news count", async () => {
	const calls: unknown[][] = [];
	await run(
		["news", "fetch", "--since", "2025-12-01", "--until", "2025-12-05"],
		env(),
		(s) => lines.push(s),
		{ eventConnectors: fakeEvents(calls) as never },
	);
	expect(JSON.parse(lines.join("\n"))).toEqual([
		{ connector: "fake_news", added: 1 },
	]);
	expect(calls).toEqual([["news", "2025-12-01", "2025-12-05"]]);
	const store = new EventStore(join(home, "series", "series.sqlite"));
	try {
		expect(store.getNews("fake:1")?.title).toBe("t");
	} finally {
		store.close();
	}
});

test("calendar fetch runs only calendar connectors, today (ET) and --days", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2025-12-09T03:00:00Z")); // Mon 22:00 ET 12-08
	try {
		const calls: unknown[][] = [];
		await run(
			["calendar", "fetch", "--days", "7"],
			env(),
			(s) => lines.push(s),
			{ eventConnectors: fakeEvents(calls) as never },
		);
		expect(calls).toEqual([["calendar", "2025-12-08", "2025-12-15"]]);
		expect(JSON.parse(lines.join("\n"))).toEqual([
			{ connector: "fake_cal", added: 2 },
		]);
	} finally {
		vi.useRealTimers();
	}
});

test("calendar fetch rejects --days outside 1..90", async () => {
	for (const d of ["0", "91", "-1", "abc", "1.5"]) {
		await expect(
			run(["calendar", "fetch", "--days", d], env(), (s) => lines.push(s), {
				eventConnectors: fakeEvents() as never,
			}),
		).rejects.toThrow(/1 to 90/);
	}
});

test("news fetch reports a failing event connector and fails", async () => {
	const failing = () => [
		{
			id: "boom",
			kind: "news" as const,
			fetch: async () => {
				throw new Error("network down");
			},
			normalize: () => ({ news: [], calendar: [] }),
			test: async () => ({ ok: false, detail: "" }),
		},
	];
	await expect(
		run(
			["news", "fetch", "--since", "2025-12-01"],
			env(),
			(s) => lines.push(s),
			{
				eventConnectors: failing as never,
			},
		),
	).rejects.toThrow(/boom \(network down\)/);
	expect(JSON.parse(lines.join("\n"))).toEqual([
		{ connector: "boom", error: "network down" },
	]);
});

test("token issue rejects --ttl outside 1..86400 before contacting the daemon", async () => {
	for (const ttl of ["0", "86401", "1e300", "-5", "9".repeat(400)])
		await expect(
			cli("token", "issue", "--scopes", "news", "--ttl", ttl),
		).rejects.toThrow(/--ttl must be an integer from 1 to 86400/);
});
