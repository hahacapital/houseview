import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import type { Manifest, UtcString } from "@houseview/protocol";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { MockSnapTradeClient } from "./connectors/mock-snaptrade/client.js";
import { generate } from "./connectors/mock-snaptrade/generator.js";
import { SeriesPriceSource } from "./connectors/mock-snaptrade/prices.js";
import type { ScenarioScript } from "./connectors/mock-snaptrade/script.js";
import { runDailyReconcile } from "./ledger/reconcile.js";
import { syncBrokerage } from "./ledger/sync.js";
import { ensureLayout } from "./paths.js";
import { Ledger } from "./store/ledger.js";
import { SqliteSeriesStore } from "./store/series.js";
import { addDays, atEt, etDate, isoUtc, parseUtc, stateDate } from "./time.js";

function listFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push(p);
		}
	};
	walk(root);
	return out.sort();
}

/**
 * Builds a frozen snapshot under `out`: a home directory holding only the
 * series rows available at `asOf` plus a ledger replayed by one 07:00 ET
 * sync + reconcile per day, and a manifest.json of file hashes. Refuses to
 * write into a non-empty `out`.
 */
export async function exportSnapshot(
	script: ScenarioScript,
	seriesHome: string,
	asOf: UtcString,
	out: string,
): Promise<Manifest> {
	if (existsSync(out) && readdirSync(out).length > 0) {
		throw new Error(`refusing to overwrite non-empty output directory: ${out}`);
	}
	const asOfDt = parseUtc(asOf);
	const home = join(out, "home");
	mkdirSync(out, { recursive: true });
	ensureLayout(home);

	const dbPath = join(home, "series", "series.sqlite");
	new SqliteSeriesStore(dbPath).close(); // creates the schema
	const db = new Database(dbPath);
	let seriesCount: number;
	try {
		db.prepare("ATTACH DATABASE ? AS src").run(
			join(seriesHome, "series", "series.sqlite"),
		);
		db.prepare("INSERT INTO series SELECT * FROM src.series").run();
		db.prepare(
			`INSERT INTO observations
			   (series_id, obs_date, available_at, value, vintage, fetched_at)
			 SELECT series_id, obs_date, available_at, value, vintage, fetched_at
			 FROM src.observations WHERE available_at <= ?`,
		).run(asOf);
		seriesCount = (
			db.prepare("SELECT count(*) n FROM series").get() as { n: number }
		).n;
		db.exec("DETACH DATABASE src");
		db.pragma("wal_checkpoint(TRUNCATE)");
	} finally {
		db.close();
	}

	const store = new SqliteSeriesStore(dbPath, { readonly: true });
	const ledger = new Ledger(home);
	try {
		// Event generation depends only on closes up to each date, so one pass
		// over everything available at asOf equals the per-day passes.
		const state = generate(
			script,
			new SeriesPriceSource(store, asOf),
			stateDate(asOfDt),
		);
		const last = etDate(asOfDt);
		for (let d = script.startDate; d <= last; d = addDays(d, 1)) {
			const now = atEt(d, "07:00");
			if (now > asOfDt) break;
			const prices = new SeriesPriceSource(store, isoUtc(now));
			await syncBrokerage(
				new MockSnapTradeClient(state, prices, () => now),
				ledger,
				now,
			);
			runDailyReconcile(ledger, now, prices);
		}
	} finally {
		store.close();
	}

	const createdAt = isoUtc(DateTime.utc());
	const files: Record<string, string> = {};
	for (const f of listFiles(out)) {
		const rel = relative(out, f).split(sep).join("/");
		if (/^home\/series\/series\.sqlite-(wal|shm)$/.test(rel)) continue;
		files[rel] = createHash("sha256").update(readFileSync(f)).digest("hex");
	}
	const manifest: Manifest = {
		scenario: script.name,
		seed: script.seed,
		asOf,
		specCommit: "d3236933aaa0",
		createdAt,
		seriesCount,
		files,
	};
	writeFileSync(
		join(out, "manifest.json"),
		`${JSON.stringify(manifest, null, "\t")}\n`,
	);
	return manifest;
}
