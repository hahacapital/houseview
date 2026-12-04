import type { ConfigSnapshot, Schedule } from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { DateTime } from "luxon";
import type { StateStore } from "../state/store.js";
import { firesPerMonth } from "./schedule.js";

/**
 * Job kinds whose attempts' cost_usd make up the history (plan 6 〔我定〕22).
 * The scheduler and runner (parts E, F) must enqueue unattended runs under
 * these kinds for the estimate to learn from them.
 */
export const COST_JOB_KIND = {
	brief: "brief",
	workflow: "workflow",
	event_wake: "event_wake",
} as const;
export type CostKind = keyof typeof COST_JOB_KIND;

/** Per-run default in USD when there is no history (〔我定〕22). */
export const DEFAULT_RUN_USD: Record<CostKind, string> = {
	brief: "0.3",
	workflow: "1.5",
	event_wake: "0.15",
};

/** How many recent attempts the history average uses. */
export const HISTORY_ATTEMPTS = 10;

export interface RunCost {
	usd: Decimal;
	basis: "history" | "default";
}

/**
 * Average of the last 10 finished attempts of this kind (for a workflow: of
 * the last 10 finished runs, each the sum of its steps), else the default.
 */
export function perRunCost(state: StateStore, kind: CostKind): RunCost {
	const dec = (c: string): Decimal[] => {
		try {
			return [new Decimal(c)];
		} catch {
			return [];
		}
	};
	// A workflow's own attempt costs nothing: its steps (child jobs) do.
	const costs =
		kind === "workflow"
			? state
					.recentChildCosts(COST_JOB_KIND.workflow, HISTORY_ATTEMPTS)
					.map((cs) =>
						cs.flatMap(dec).reduce((a, b) => a.plus(b), new Decimal(0)),
					)
			: state
					.recentAttemptCosts(COST_JOB_KIND[kind], HISTORY_ATTEMPTS)
					.flatMap(dec);
	if (costs.length === 0)
		return { usd: new Decimal(DEFAULT_RUN_USD[kind]), basis: "default" };
	return {
		usd: costs.reduce((a, b) => a.plus(b), new Decimal(0)).div(costs.length),
		basis: "history",
	};
}

export interface MonthlyEstimate {
	usd: Decimal;
	/** "history" only when every part used history. */
	basis: "history" | "default";
	/** Per schedule id, plus "event_wake" when event alerts are on. */
	parts: Map<string, { usd: Decimal; perRun: RunCost; runs: number }>;
}

/** The zone a schedules file runs in. */
export function scheduleZone(cfg: ConfigSnapshot, localZone: string): string {
	return cfg.schedules.timezone ?? localZone;
}

/** Monthly estimate of every unattended run `cfg` would start. */
export function monthlyEstimate(
	cfg: ConfigSnapshot,
	state: StateStore,
	now: DateTime,
	localZone: string,
): MonthlyEstimate {
	const parts: MonthlyEstimate["parts"] = new Map();
	const cache = new Map<CostKind, RunCost>();
	const cost = (k: CostKind) => {
		let c = cache.get(k);
		if (c === undefined) {
			c = perRunCost(state, k);
			cache.set(k, c);
		}
		return c;
	};
	const tz = scheduleZone(cfg, localZone);
	for (const s of cfg.schedules.items) {
		if (!s.enabled) continue;
		const perRun = cost(scheduleCostKind(s));
		const runs = firesPerMonth(s.cron, tz, now);
		parts.set(s.id, { usd: perRun.usd.times(runs), perRun, runs });
	}
	if (cfg.push.event_alerts.enabled) {
		// Upper bound: every daily wakeup used, every day.
		const perRun = cost("event_wake");
		const runs = cfg.limits.daily_wakeups * 30;
		parts.set("event_wake", { usd: perRun.usd.times(runs), perRun, runs });
	}
	let usd = new Decimal(0);
	let basis: MonthlyEstimate["basis"] = "history";
	for (const p of parts.values()) {
		usd = usd.plus(p.usd);
		if (p.perRun.basis === "default") basis = "default";
	}
	if (parts.size === 0) basis = "default";
	return { usd, basis, parts };
}

export function scheduleCostKind(s: Schedule): CostKind {
	return s.kind === "workflow" ? "workflow" : "brief";
}

export function usd(d: Decimal): string {
	return d.toFixed(2);
}
