import {
	appendFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { RUN_ID_RE, type UtcString } from "@houseview/protocol";
import type { DateTime } from "luxon";
import type { StateStore } from "../state/store.js";
import { type Clock, isoUtc, parseUtc } from "../time.js";

/** Backtest run records older than this, and cited nowhere, are deleted (plan 6 decision 19). */
export const BACKTEST_RETENTION_DAYS = 90;
/** Decided proposals are kept this long. */
export const PROPOSAL_RETENTION_DAYS = 90;

export interface HousekeepingResult {
	at: UtcString;
	backtests: { scanned: number; referenced: number; deleted: string[] };
	proposals: { expired: number; deleted: number };
}

export interface HousekeepingDeps {
	home: string;
	state: StateStore;
	clock: Clock;
}

const BT_REF = /bt:([0-9a-f]{16})/g;

/**
 * Weekly system job: delete stale uncited backtest records, expire and prune proposals,
 * and append the result to logs/housekeeping.jsonl (nothing is pushed).
 */
export function housekeeping(deps: HousekeepingDeps): HousekeepingResult {
	const now = deps.clock();
	const result: HousekeepingResult = {
		at: isoUtc(now),
		backtests: pruneBacktests(deps.home, now),
		proposals: {
			expired: deps.state.expireProposals(),
			deleted: deps.state.deleteProposalsDecidedBefore(
				isoUtc(now.minus({ days: PROPOSAL_RETENTION_DAYS })),
			),
		},
	};
	const logs = join(deps.home, "logs");
	mkdirSync(logs, { recursive: true });
	appendFileSync(
		join(logs, "housekeeping.jsonl"),
		`${JSON.stringify(result)}\n`,
	);
	return result;
}

function pruneBacktests(
	home: string,
	now: DateTime,
): HousekeepingResult["backtests"] {
	const dir = join(home, "runs", "backtests");
	const ids = listDir(dir)
		.filter((n) => n.endsWith(".json") && RUN_ID_RE.test(n.slice(0, -5)))
		.map((n) => n.slice(0, -5))
		.sort();
	const cited = citedRunIds(home);
	const cutoff = now.minus({ days: BACKTEST_RETENTION_DAYS }).toMillis();
	const deleted: string[] = [];
	for (const id of ids) {
		if (cited.has(id)) continue;
		const path = join(dir, `${id}.json`);
		const t = recordTime(path);
		if (t === null || t >= cutoff) continue;
		try {
			unlinkSync(path);
			deleted.push(id);
		} catch {
			// gone already, or not ours to delete; try again next week
		}
	}
	return {
		scanned: ids.length,
		referenced: ids.filter((id) => cited.has(id)).length,
		deleted,
	};
}

/** Run ids cited as `bt:<id>` in any file under conclusions/ or runs/<dir>/ (not runs/backtests). */
function citedRunIds(home: string): Set<string> {
	const cited = new Set<string>();
	const scan = (path: string): void => {
		for (const text of textFiles(path)) {
			for (const m of text.matchAll(BT_REF)) cited.add(m[1] as string);
		}
	};
	scan(join(home, "conclusions"));
	const runs = join(home, "runs");
	for (const name of listDir(runs)) {
		if (name !== "backtests") scan(join(runs, name));
	}
	return cited;
}

/** Contents of every regular file under `path` (symlinks are not followed). */
function* textFiles(path: string): Generator<string> {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(path);
	} catch {
		return;
	}
	if (st.isDirectory()) {
		for (const name of listDir(path)) yield* textFiles(join(path, name));
	} else if (st.isFile()) {
		try {
			yield readFileSync(path, "utf8");
		} catch {
			// unreadable: cites nothing we can see
		}
	}
}

/** The record's asOf in epoch ms, or its mtime when asOf is missing or unreadable. */
function recordTime(path: string): number | null {
	try {
		const asOf = (JSON.parse(readFileSync(path, "utf8")) as { asOf?: unknown })
			.asOf;
		if (typeof asOf === "string") return parseUtc(asOf).toMillis();
	} catch {
		// fall through to mtime
	}
	try {
		return lstatSync(path).mtimeMs;
	} catch {
		return null;
	}
}

function listDir(path: string): string[] {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}
