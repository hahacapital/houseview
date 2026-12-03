import { Cron } from "croner";
import { DateTime } from "luxon";

/** A bad cron expression; the message is Chinese and safe to show. */
export class CronError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CronError";
	}
}

function cron(expr: string, tz: string): Cron {
	const e = expr.trim();
	if (e.split(/\s+/).length !== 5)
		throw new CronError(
			`cron 要写 5 段：分 时 日 月 周（收到 "${e.slice(0, 100)}"）`,
		);
	try {
		// Vixie semantics: day-of-month OR day-of-week when both are set.
		return new Cron(e, { timezone: tz, mode: "5-part", domAndDow: false });
	} catch (err) {
		const why = err instanceof Error ? err.message.slice(0, 200) : "";
		throw new CronError(`cron 表达式无效："${e.slice(0, 100)}"（${why}）`);
	}
}

/** Throws CronError unless `expr` is a valid five-field cron. */
export function checkCron(expr: string): void {
	cron(expr, "UTC");
}

/** The next `n` fire times strictly after `from`, in zone `tz`. */
export function nextFires(
	expr: string,
	tz: string,
	from: DateTime,
	n: number,
): DateTime[] {
	const c = cron(expr, tz);
	return c
		.nextRuns(n, from.toJSDate())
		.map((d) => DateTime.fromJSDate(d, { zone: tz }));
}

/**
 * Fire times in (a, b], in zone `tz`, at most `max` (a long-stopped daemon
 * asks about a long gap; callers only need the last few).
 */
export function firesBetween(
	expr: string,
	tz: string,
	a: DateTime,
	b: DateTime,
	max = 10_000,
): DateTime[] {
	const c = cron(expr, tz);
	const out: DateTime[] = [];
	const end = b.toMillis();
	let cur: Date | null = a.toJSDate();
	while (out.length < max) {
		cur = c.nextRun(cur);
		if (cur === null || cur.getTime() > end) break;
		out.push(DateTime.fromJSDate(cur, { zone: tz }));
	}
	return out;
}

/**
 * Average fires per month, from up to a year (or `sample` fires) ahead.
 * Used for monthly cost estimates.
 */
export function firesPerMonth(
	expr: string,
	tz: string,
	from: DateTime,
	sample = 2000,
): number {
	const year = from.plus({ days: 365 });
	const fires = firesBetween(expr, tz, from, year, sample);
	if (fires.length === 0) return 0;
	const last = fires.at(-1) as DateTime;
	const spanDays =
		fires.length < sample ? 365 : last.diff(from, "days").days || 1;
	return (fires.length / spanDays) * (365 / 12);
}

const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六", "日"];

/**
 * Chinese text for the four common shapes (daily, weekdays, weekly on given
 * days, every N minutes); anything else is returned as the expression.
 */
export function describeCron(expr: string): string {
	const e = expr.trim();
	const p = e.split(/\s+/);
	if (p.length !== 5) return e;
	const [min, hour, dom, mon, dow] = p as [
		string,
		string,
		string,
		string,
		string,
	];
	const every = /^\*\/(\d+)$/.exec(min);
	if (every && hour === "*" && dom === "*" && mon === "*" && dow === "*")
		return `每 ${Number(every[1])} 分钟`;
	if (!/^\d+$/.test(min) || !/^\d+$/.test(hour) || dom !== "*" || mon !== "*")
		return e;
	const at = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`;
	if (dow === "*") return `每天 ${at}`;
	if (dow === "1-5") return `工作日 ${at}`;
	if (/^[0-7](,[0-7])*$/.test(dow)) {
		const days = dow.split(",").map((d) => WEEKDAY[Number(d)]);
		return `每周${days.join("、")} ${at}`;
	}
	return e;
}
