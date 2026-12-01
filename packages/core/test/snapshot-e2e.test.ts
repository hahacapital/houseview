import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Manifest, type UtcString, zManifest } from "@houseview/protocol";
import Database from "better-sqlite3";
import { beforeAll, expect, test } from "vitest";
import {
	loadScript,
	scenarioPath,
} from "../src/connectors/mock-snaptrade/script.js";
import { exportSnapshot } from "../src/snapshot.js";
import { Ledger } from "../src/store/ledger.js";
import { SqliteSeriesStore } from "../src/store/series.js";
import { addDays, atEt, etDate, isoUtc, parseUtc } from "../src/time.js";

const BASELINE = loadScript(scenarioPath("baseline"));
const AS_OF: UtcString = "2026-08-01T12:00:00Z";
const EQUITIES = ["VTI", "VXUS", "BND", "JNJ", "PG", "KO", "XOM", "JPM", "HD"];
const CRYPTO = ["BTC", "ETH"];

/** Synthetic closes for every weekday (equities) / day (crypto), written in one transaction. */
function writeFixture(
	home: string,
	revise?: { from: string; to: string; availableAt: UtcString },
): number {
	mkdirSync(join(home, "series"), { recursive: true });
	const store = new SqliteSeriesStore(join(home, "series", "series.sqlite"));
	const fetchedAt: UtcString = "2026-08-02T00:00:00Z";
	const obs: Parameters<SqliteSeriesStore["addObservations"]>[0] = [];
	let i = 0;
	for (let d = "2025-12-01"; d <= "2026-08-01"; d = addDays(d, 1), i++) {
		const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
		for (const [k, sym] of [...EQUITIES, ...CRYPTO].entries()) {
			const crypto = CRYPTO.includes(sym);
			if (!crypto && (wd === 0 || wd === 6)) continue;
			const base = sym === "BTC" ? 90000 : sym === "ETH" ? 3000 : 50 + k * 20;
			obs.push({
				seriesId: crypto
					? `coinbase:${sym}-USD:close`
					: `yahoo:${sym}:close_raw`,
				obsDate: d,
				availableAt: crypto
					? `${addDays(d, 1)}T00:00:00Z`
					: isoUtc(atEt(d, "16:00")),
				value: base + ((i * 7 + k * 3) % 11),
				vintage: "",
				fetchedAt,
			});
		}
	}
	// rows only knowable after AS_OF (the fixture's last day's crypto close, plus
	// one equity close for the following Monday)
	obs.push({
		seriesId: "yahoo:VTI:close_raw",
		obsDate: "2026-08-03",
		availableAt: isoUtc(atEt("2026-08-03", "16:00")),
		value: 1,
		vintage: "",
		fetchedAt: "2026-08-04T00:00:00Z",
	});
	for (const sym of [...EQUITIES, ...CRYPTO]) {
		const crypto = CRYPTO.includes(sym);
		store.upsertSeries({
			id: crypto ? `coinbase:${sym}-USD:close` : `yahoo:${sym}:close_raw`,
			name: sym,
			source: crypto ? "coinbase" : "yahoo",
			unit: "USD",
			freq: "D",
			connectorHash: "",
			license: "",
		});
	}
	if (revise) {
		// a later vintage of every equity close in [from, to], doubled
		const revised = obs
			.filter(
				(o) =>
					o.seriesId.startsWith("yahoo:") &&
					o.obsDate >= revise.from &&
					o.obsDate <= revise.to,
			)
			.map((o) => ({
				...o,
				value: (o.value ?? 0) * 2,
				vintage: "r1",
				availableAt: revise.availableAt,
				fetchedAt: revise.availableAt,
			}));
		obs.push(...revised);
	}
	store.addObservations(obs);
	store.close();
	return obs.length;
}

let seriesHome: string;
let out: string;
let manifest: Manifest;

beforeAll(async () => {
	seriesHome = mkdtempSync(join(tmpdir(), "hv-e2e-src-"));
	writeFixture(seriesHome);
	out = join(mkdtempSync(join(tmpdir(), "hv-e2e-out-")), "snap");
	manifest = await exportSnapshot(BASELINE, seriesHome, AS_OF, out);
}, 120_000);

test("snapshot has no future data", () => {
	const db = new Database(join(out, "home/series/series.sqlite"), {
		readonly: true,
	});
	expect(
		db
			.prepare("select count(*) n from observations where available_at > ?")
			.get(AS_OF),
	).toEqual({ n: 0 });
	const snapRows = (
		db.prepare("select count(*) n from observations").get() as { n: number }
	).n;
	db.close();
	const src = new Database(join(seriesHome, "series/series.sqlite"), {
		readonly: true,
	});
	const total = (
		src.prepare("select count(*) n from observations").get() as { n: number }
	).n;
	const future = (
		src
			.prepare("select count(*) n from observations where available_at > ?")
			.get(AS_OF) as { n: number }
	).n;
	src.close();
	expect(future).toBeGreaterThan(0);
	expect(snapRows).toBe(total - future);
	expect(snapRows).toBeLessThan(total);
	const cutoff = addDays(etDate(parseUtc(AS_OF)), -1);
	const txns = new Ledger(join(out, "home")).transactions();
	expect(txns.length).toBeGreaterThan(0);
	expect(txns.every((t) => t.tradeDate <= cutoff)).toBe(true);
});

test("snapshot detects baseline faults", () => {
	const kinds = new Set(
		new Ledger(join(out, "home"))
			.readReconcile()
			.flatMap((r) => r.issues.map((i) => `${r.target}:${i.kind}`)),
	);
	expect(kinds).toContain("2026-03-10:unit_mismatch");
	expect(kinds).toContain("2026-07-14:connection_disabled");
	expect([...kinds].some((k) => k.endsWith(":missing_cost_basis"))).toBe(true);
});

test("manifest hashes match files", () => {
	const m = zManifest.parse(
		JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")),
	);
	expect(m).toEqual(manifest);
	expect(m.scenario).toBe("baseline");
	expect(m.asOf).toBe(AS_OF);
	expect(m.specCommit).toBe("d3236933aaa0");
	expect(m.seriesCount).toBe(EQUITIES.length + CRYPTO.length);
	expect(Object.keys(m.files)).toContain("home/series/series.sqlite");
	expect(Object.keys(m.files)).toContain("home/ledger/transactions.jsonl");
	expect(Object.keys(m.files)).not.toContain("manifest.json");
	for (const [rel, sha] of Object.entries(m.files)) {
		expect(
			createHash("sha256")
				.update(readFileSync(join(out, rel)))
				.digest("hex"),
		).toBe(sha);
	}
});

test("refuses to write into a non-empty output directory", async () => {
	await expect(
		exportSnapshot(BASELINE, seriesHome, AS_OF, out),
	).rejects.toThrow(/non-empty/);
	const empty = mkdtempSync(join(tmpdir(), "hv-e2e-empty-"));
	writeFileSync(join(empty, "x"), "1");
	await expect(
		exportSnapshot(BASELINE, seriesHome, AS_OF, empty),
	).rejects.toThrow(/non-empty/);
	expect(existsSync(join(empty, "home"))).toBe(false);
});

test("export leaves no sqlite sidecar files, so the manifest covers every file", () => {
	const all = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
			e.isDirectory()
				? all(join(dir, e.name)).map((f) => `${e.name}/${f}`)
				: [e.name],
		);
	const files = all(out);
	expect(files.some((f) => /-(wal|shm|journal)$/.test(f))).toBe(false);
	expect(files.filter((f) => f !== "manifest.json").sort()).toEqual(
		Object.keys(manifest.files).sort(),
	);
});

test("a later revision never leaks into earlier days", async () => {
	const REVISED_AT: UtcString = "2026-06-10T00:00:00Z";
	const home2 = mkdtempSync(join(tmpdir(), "hv-e2e-rev-"));
	writeFixture(home2, {
		from: "2026-03-01",
		to: "2026-03-31",
		availableAt: REVISED_AT,
	});
	const out2 = join(mkdtempSync(join(tmpdir(), "hv-e2e-out2-")), "snap");
	await exportSnapshot(BASELINE, home2, AS_OF, out2);

	const dates = (h: string) => new Ledger(h).snapshotDates();
	const before = (h: string) => dates(h).filter((d) => d < "2026-06-09");
	const L1 = new Ledger(join(out, "home"));
	const L2 = new Ledger(join(out2, "home"));
	// everything written before the revision became visible is identical
	expect(before(join(out2, "home"))).toEqual(before(join(out, "home")));
	for (const d of before(join(out, "home"))) {
		expect(L2.readSnapshot(d)).toEqual(L1.readSnapshot(d));
	}
	const early = (L: Ledger) => L.transactions({ end: "2026-06-08" });
	expect(early(L2)).toEqual(early(L1));
	expect(early(L1).some((t) => t.tradeDate >= "2026-03-01")).toBe(true);
	// ...while the revision does change what is generated afterwards
	const last = dates(join(out, "home")).at(-1) as string;
	expect(L2.readSnapshot(last)).not.toEqual(L1.readSnapshot(last));
}, 180_000);

test("only the scripted position fault produces unit mismatches", () => {
	const mismatches = new Ledger(join(out, "home"))
		.readReconcile()
		.flatMap((r) =>
			r.issues
				.filter((i) => i.kind === "unit_mismatch")
				.map((i) => `${r.target}:${i.symbol}:${i.delta?.toString()}`),
		);
	expect(mismatches).toEqual(["2026-03-10:KO:-5", "2026-03-21:KO:5"]);
});
