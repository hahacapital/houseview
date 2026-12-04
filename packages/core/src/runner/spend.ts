import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type ConfigSnapshot,
	LIMIT_DEFAULTS,
	makeRef,
	type Num,
	type SpendField,
	type UtcString,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { DateTime } from "luxon";
import { COST_JOB_KIND, scheduleZone } from "../config/cost.js";
import type { DaemonServices } from "../daemon/services.js";
import type { StateStore } from "../state/store.js";
import { isoUtc } from "../time.js";
import { jobTrigger, runDir } from "./meta.js";

/**
 * The zone "this month" is counted in: schedules.yaml's, else the machine's
 * (the zone push.yaml's quiet hours and daily caps use too).
 */
export function spendZone(svc: Pick<DaemonServices, "config">): string {
	const c = svc.config;
	if (c === undefined) return "UTC";
	return scheduleZone(c.config(), c.localZone);
}

/** The local month `now` falls in, YYYY-MM. */
export function monthOf(now: DateTime, tz: string): string {
	return now.setZone(tz).toFormat("yyyy-MM");
}

/** [start, end) of a local month, in UTC. */
export function monthWindow(
	month: string,
	tz: string,
): { from: UtcString; to: UtcString } {
	const start = DateTime.fromFormat(month, "yyyy-MM", { zone: tz });
	if (!start.isValid) throw new Error(`bad month ${month}`);
	return { from: isoUtc(start), to: isoUtc(start.plus({ months: 1 })) };
}

function dec(s: string): Decimal {
	try {
		return new Decimal(s);
	} catch {
		return new Decimal(0);
	}
}

/**
 * Sum of cost_usd of every attempt that ended in this local month (plan 6
 * F3), failed and timed-out ones included.
 */
export function spentThisMonth(
	state: StateStore,
	tz: string,
	now: DateTime,
): Decimal {
	const { from, to } = monthWindow(monthOf(now, tz), tz);
	return state
		.attemptCostsEnded(from, to)
		.reduce((s, r) => s.plus(dec(r.costUsd)), new Decimal(0));
}

/** The raw numbers of a month's spend, counted up to `asOf` (spend_summary, spend refs). */
export interface SpendTotals {
	month: string;
	total: Decimal;
	runs: number;
	byKind: Map<string, Decimal>;
	byHarness: Map<string, Decimal>;
	cap: Decimal;
}

export function spendTotals(
	state: StateStore,
	o: { month: string; tz: string; asOf: UtcString; cap: number },
): SpendTotals {
	const { from, to } = monthWindow(o.month, o.tz);
	const byKind = new Map<string, Decimal>();
	const byHarness = new Map<string, Decimal>();
	let total = new Decimal(0);
	let runs = 0;
	for (const r of state.attemptCostsEnded(from, to, o.asOf)) {
		const c = dec(r.costUsd);
		total = total.plus(c);
		runs++;
		byKind.set(r.kind, (byKind.get(r.kind) ?? new Decimal(0)).plus(c));
		const h = r.harness ?? "unknown";
		byHarness.set(h, (byHarness.get(h) ?? new Decimal(0)).plus(c));
	}
	return {
		month: o.month,
		total,
		runs,
		byKind,
		byHarness,
		cap: new Decimal(o.cap),
	};
}

/** Money as written in spend results: two decimals. */
export const usd2 = (d: Decimal) => d.toFixed(2);

/** remaining = max(0, cap − total), from the total as shown, so the two add up to the cap. */
export function remaining(t: SpendTotals): Decimal {
	const r = t.cap.minus(usd2(t.total));
	return r.isNegative() ? new Decimal(0) : r;
}

/** One number of a SpendTotals, as its ref resolves it. */
export function spendValue(
	t: SpendTotals,
	field: SpendField,
	key: string | null,
): string | number | null {
	switch (field) {
		case "total_usd":
			return usd2(t.total);
		case "runs":
			return t.runs;
		case "cap_usd":
			return usd2(t.cap);
		case "remaining_usd":
			return usd2(remaining(t));
		case "by_kind": {
			const v = t.byKind.get(key ?? "");
			return v === undefined ? null : usd2(v);
		}
		case "by_harness": {
			const v = t.byHarness.get(key ?? "");
			return v === undefined ? null : usd2(v);
		}
	}
}

export function capOf(cfg: ConfigSnapshot | undefined): number {
	return cfg?.limits.monthly_usd ?? LIMIT_DEFAULTS.monthly_usd;
}

/** Where a spend summary reads from: the daemon, or the config service alone (config_show). */
export interface SpendSource {
	state: StateStore;
	cfg: ConfigSnapshot | undefined;
	/** The zone schedules.yaml falls back to. */
	localZone: string;
	now: DateTime;
}

export function spendSource(svc: DaemonServices): SpendSource {
	return {
		state: svc.state,
		cfg: svc.config?.config(),
		localZone: svc.config?.localZone ?? "UTC",
		now: svc.runtime.clock(),
	};
}

/**
 * spend_summary (plan 6 F3): the month's spend up to now, every number with a
 * `spend:<month>@<now>:<field>` ref. `cap_usd` and `remaining_usd` use the
 * current limits.yaml.
 */
export function spendSummary(src: SpendSource, month?: string) {
	const tz = src.cfg ? scheduleZone(src.cfg, src.localZone) : src.localZone;
	const m = month ?? monthOf(src.now, tz);
	const asOf = isoUtc(src.now);
	const t = spendTotals(src.state, {
		month: m,
		tz,
		asOf,
		cap: capOf(src.cfg),
	});
	const num = (field: SpendField, key: string | null = null): Num => ({
		value: spendValue(t, field, key),
		ref: makeRef({ kind: "spend", month: m, asOf, field, key }),
	});
	const keyed = (field: "by_kind" | "by_harness", keys: Iterable<string>) =>
		Object.fromEntries([...keys].sort().map((k) => [k, num(field, k)]));
	return {
		month: m,
		timezone: tz,
		as_of: asOf,
		total_usd: num("total_usd"),
		estimated: true as const,
		by_kind: keyed("by_kind", t.byKind.keys()),
		by_harness: keyed("by_harness", t.byHarness.keys()),
		runs: num("runs"),
		cap_usd: num("cap_usd"),
		remaining_usd: num("remaining_usd"),
		note: "花费都是估算：Claude 用它自己报的数，Codex 按价格表算；运行中途被停下、没报花费的按这次的预算上限计。",
	};
}

/** provenance.status from runs/<job>/meta.json, when the run recorded one. */
function provenanceStatus(home: string, jobId: string): string | null {
	const p = join(runDir(home, jobId), "meta.json");
	if (!existsSync(p)) return null;
	try {
		const s = (JSON.parse(readFileSync(p, "utf8")) as { provenance?: unknown })
			.provenance;
		const st = (s as { status?: unknown } | undefined)?.status;
		return typeof st === "string" ? st : null;
	} catch {
		return null;
	}
}

/**
 * runs_list (plan 6 F3): recent unattended runs, newest first. A workflow
 * is one run: its attempts and cost are its steps'.
 */
export function runsList(
	svc: DaemonServices,
	o: { limit: number; kind?: string },
) {
	const runs = svc.state
		.recentRuns({
			kinds: Object.values(COST_JOB_KIND),
			limit: o.limit,
			...(o.kind !== undefined && { kind: o.kind }),
		})
		.map((j) => {
			const attempts = svc.state.listAttempts(j.id);
			const steps = svc.state
				.listChildJobs(j.id)
				.flatMap((c) => svc.state.listAttempts(c.id));
			const costs = [...attempts, ...steps].filter((a) => a.costUsd !== null);
			return {
				job_id: j.id,
				kind: j.kind,
				trigger: jobTrigger(j.payload),
				status: j.status,
				started_at: attempts[0]?.startedAt ?? null,
				attempts: steps.length > 0 ? steps.length : attempts.length,
				cost_usd:
					costs.length === 0
						? null
						: usd2(
								costs.reduce(
									(s, a) => s.plus(dec(a.costUsd as string)),
									new Decimal(0),
								),
							),
				error: attempts.at(-1)?.error ?? null,
				provenance_status: provenanceStatus(svc.runtime.home, j.id),
			};
		});
	return { runs, cost_estimated: true };
}
