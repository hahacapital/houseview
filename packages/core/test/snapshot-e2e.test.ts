import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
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
function writeFixture(home: string): number {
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
	expect(
		(db.prepare("select count(*) n from observations").get() as { n: number })
			.n,
	).toBeGreaterThan(0);
	db.close();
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
