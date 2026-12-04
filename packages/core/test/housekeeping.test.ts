import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { DateTime } from "luxon";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { housekeeping } from "../src/jobs/housekeeping.js";
import { ensureLayout } from "../src/paths.js";
import { StateStore } from "../src/state/store.js";
import { isoUtc } from "../src/time.js";

const NOW = DateTime.fromISO("2026-12-06T08:00:00Z", { zone: "utc" });
const ago = (days: number) => isoUtc(NOW.minus({ days }));

const ID_NEW = "1111111111111111";
const ID_OLD = "2222222222222222";
const ID_CITED = "3333333333333333";

let home: string;
let state: StateStore;
let db: Database.Database;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "hv-hk-"));
	ensureLayout(home);
	const path = join(home, "state", "state.sqlite");
	state = new StateStore(path, () => NOW);
	db = new Database(path);
});
afterEach(() => {
	db.close();
	state.close();
	rmSync(home, { recursive: true, force: true });
});

const recordPath = (id: string) =>
	join(home, "runs", "backtests", `${id}.json`);
function record(id: string, asOfDaysAgo: number): void {
	writeFileSync(
		recordPath(id),
		JSON.stringify({ kind: "backtest_run", asOf: ago(asOfDaysAgo) }),
	);
}
function file(rel: string, text: string): void {
	const p = join(home, rel);
	mkdirSync(dirname(p), { recursive: true });
	writeFileSync(p, text);
}
const run = () => housekeeping({ home, state, clock: () => NOW });

describe("housekeeping: backtest records", () => {
	it("deletes only records older than 90 days that nothing cites", () => {
		record(ID_NEW, 10);
		record(ID_OLD, 100);
		record(ID_CITED, 100);
		file(
			"conclusions/2026/jpm.md",
			`MA120 回测年化 12%（bt:${ID_CITED}:%2Fresult%2Fmetrics%2Fcagr）`,
		);
		const r = run();
		expect(existsSync(recordPath(ID_NEW))).toBe(true);
		expect(existsSync(recordPath(ID_OLD))).toBe(false);
		expect(existsSync(recordPath(ID_CITED))).toBe(true);
		expect(r.backtests).toEqual({
			scanned: 3,
			referenced: 1,
			deleted: [ID_OLD],
		});
	});

	it("keeps a record cited from any text file under runs/<job>/", () => {
		record(ID_CITED, 200);
		file(
			"runs/job-1/attempt-1.jsonl",
			`${JSON.stringify({ ref: `bt:${ID_CITED}:%2Fresult` })}\n`,
		);
		run();
		expect(existsSync(recordPath(ID_CITED))).toBe(true);
	});

	it("does not count a citation inside runs/backtests itself", () => {
		record(ID_OLD, 100);
		writeFileSync(
			recordPath(ID_CITED),
			JSON.stringify({ asOf: ago(100), note: `bt:${ID_OLD}:` }),
		);
		expect(run().backtests.deleted.sort()).toEqual([ID_OLD, ID_CITED]);
	});

	it("falls back to the file time when a record has no readable asOf", () => {
		writeFileSync(recordPath(ID_OLD), "{not json");
		const old = NOW.minus({ days: 120 }).toJSDate();
		utimesSync(recordPath(ID_OLD), old, old);
		writeFileSync(recordPath(ID_NEW), "{}");
		run();
		expect(existsSync(recordPath(ID_OLD))).toBe(false);
		expect(existsSync(recordPath(ID_NEW))).toBe(true);
	});

	it("leaves files that are not run records alone", () => {
		const other = join(home, "runs", "backtests", "notes.txt");
		writeFileSync(other, "x");
		utimesSync(other, new Date(0), new Date(0));
		run();
		expect(existsSync(other)).toBe(true);
	});

	it("works on a home without conclusions or runs", () => {
		rmSync(join(home, "conclusions"), { recursive: true });
		rmSync(join(home, "runs"), { recursive: true });
		expect(run().backtests).toEqual({ scanned: 0, referenced: 0, deleted: [] });
	});
});

describe("housekeeping: proposals", () => {
	function proposal(
		id: string,
		status: string,
		expiresAt: string,
		decidedAt: string | null = null,
	): void {
		db.prepare(
			`INSERT INTO proposals(id, change, preview, base_hashes, status, created_at, expires_at, decided_at)
			 VALUES (?, '{}', '{}', '{}', ?, ?, ?, ?)`,
		).run(id, status, ago(200), expiresAt, decidedAt);
	}
	const rows = () =>
		Object.fromEntries(
			(
				db.prepare("SELECT id, status, decided_at FROM proposals").all() as {
					id: string;
					status: string;
					decided_at: string | null;
				}[]
			).map((r) => [r.id, [r.status, r.decided_at]]),
		);

	it("expires open proposals past their deadline and deletes old decided ones", () => {
		proposal("open-live", "open", isoUtc(NOW.plus({ minutes: 5 })));
		proposal("open-stale", "open", isoUtc(NOW.minus({ minutes: 1 })));
		proposal("awaiting-stale", "awaiting_confirmation", ago(1));
		proposal("applied-old", "applied", ago(100), ago(100));
		proposal("expired-old", "expired", ago(95), ago(91));
		proposal("cancelled-recent", "cancelled", ago(10), ago(10));
		const r = run();
		expect(r.proposals).toEqual({ expired: 2, deleted: 2 });
		expect(rows()).toEqual({
			"open-live": ["open", null],
			"open-stale": ["expired", isoUtc(NOW)],
			"awaiting-stale": ["expired", isoUtc(NOW)],
			"cancelled-recent": ["cancelled", ago(10)],
		});
	});
});

describe("housekeeping: log", () => {
	it("appends one JSON line per run to logs/housekeeping.jsonl", () => {
		record(ID_OLD, 100);
		run();
		run();
		const lines = readFileSync(join(home, "logs", "housekeeping.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatchObject({
			at: isoUtc(NOW),
			backtests: { deleted: [ID_OLD] },
			proposals: { expired: 0, deleted: 0 },
		});
		expect(lines[1].backtests.deleted).toEqual([]);
	});
});
