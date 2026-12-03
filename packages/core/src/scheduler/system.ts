import { ET } from "../time.js";

/** A timer the daemon owns, written in code rather than schedules.yaml (plan 6 〔我定〕15). */
export interface SystemTask {
	/** "sys:" + name; user schedule ids are slugs, so they never collide. */
	id: string;
	cron: string;
	/** An IANA zone, or "schedule" for the configured schedules zone. */
	zone: string;
	/** A fire older than this is not caught up after downtime. */
	catchupMinutes: number;
	/** What a fire starts: a chain of jobs, or one job of this kind. */
	start: { chain: readonly string[] } | { job: string };
}

/**
 * Every evening after the US close: fetch series (each from its last stored
 * date) BEFORE mock sync, which refuses until the latest closes are stored;
 * then news and calendar, mock sync with reconcile, new reconcile differences
 * pushed, and rule alerts. Each step is enqueued when the one before it
 * succeeds; sync.series and sync.events record partial failures and succeed.
 */
export const DAILY_CHAIN = [
	"sync.series",
	"sync.events",
	"sync.mock",
	"reconcile.push",
	"rules.eval",
] as const;

export const SYSTEM_SCHEDULE: readonly SystemTask[] = [
	{
		id: "sys:daily_chain",
		cron: "30 18 * * *",
		zone: ET,
		// Late enough that a daemon started during the evening still syncs.
		catchupMinutes: 360,
		start: { chain: DAILY_CHAIN },
	},
	{
		// Only written while push.yaml event_alerts.enabled (plan 6 E4).
		id: "sys:event_scan",
		cron: "*/15 * * * *",
		zone: "UTC",
		catchupMinutes: 10,
		start: { job: "event_scan" },
	},
	{
		// Sunday 03:00 in the configured schedules zone (the machine's by default).
		id: "sys:housekeeping",
		cron: "0 3 * * 0",
		zone: "schedule",
		catchupMinutes: 6 * 24 * 60,
		start: { job: "housekeeping" },
	},
];
