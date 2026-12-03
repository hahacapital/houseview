import type { IsoDate } from "@houseview/protocol";
import { DateTime } from "luxon";
import { addDays } from "../time.js";

/**
 * NYSE full-day closures and 13:00 early closes, 2018-01-01 to 2027-12-31
 * (plan 6 〔我定〕16). Source: the NYSE "Holidays & Trading Hours" page
 * (https://www.nyse.com/markets/hours-calendars) and its archived versions,
 * including the special closures for President George H. W. Bush (2018-12-05)
 * and President Jimmy Carter (2025-01-09). Extend both lists before 2028;
 * dates outside the range throw so a stale table is noticed.
 */
export const NYSE_FIRST = "2018-01-01";
export const NYSE_LAST = "2027-12-31";

export const NYSE_HOLIDAYS: ReadonlySet<IsoDate> = new Set([
	// 2018
	"2018-01-01",
	"2018-01-15",
	"2018-02-19",
	"2018-03-30",
	"2018-05-28",
	"2018-07-04",
	"2018-09-03",
	"2018-11-22",
	"2018-12-05",
	"2018-12-25",
	// 2019
	"2019-01-01",
	"2019-01-21",
	"2019-02-18",
	"2019-04-19",
	"2019-05-27",
	"2019-07-04",
	"2019-09-02",
	"2019-11-28",
	"2019-12-25",
	// 2020
	"2020-01-01",
	"2020-01-20",
	"2020-02-17",
	"2020-04-10",
	"2020-05-25",
	"2020-07-03",
	"2020-09-07",
	"2020-11-26",
	"2020-12-25",
	// 2021 (2022-01-01 is a Saturday: not observed)
	"2021-01-01",
	"2021-01-18",
	"2021-02-15",
	"2021-04-02",
	"2021-05-31",
	"2021-07-05",
	"2021-09-06",
	"2021-11-25",
	"2021-12-24",
	// 2022 (Juneteenth from 2022)
	"2022-01-17",
	"2022-02-21",
	"2022-04-15",
	"2022-05-30",
	"2022-06-20",
	"2022-07-04",
	"2022-09-05",
	"2022-11-24",
	"2022-12-26",
	// 2023
	"2023-01-02",
	"2023-01-16",
	"2023-02-20",
	"2023-04-07",
	"2023-05-29",
	"2023-06-19",
	"2023-07-04",
	"2023-09-04",
	"2023-11-23",
	"2023-12-25",
	// 2024
	"2024-01-01",
	"2024-01-15",
	"2024-02-19",
	"2024-03-29",
	"2024-05-27",
	"2024-06-19",
	"2024-07-04",
	"2024-09-02",
	"2024-11-28",
	"2024-12-25",
	// 2025
	"2025-01-01",
	"2025-01-09",
	"2025-01-20",
	"2025-02-17",
	"2025-04-18",
	"2025-05-26",
	"2025-06-19",
	"2025-07-04",
	"2025-09-01",
	"2025-11-27",
	"2025-12-25",
	// 2026
	"2026-01-01",
	"2026-01-19",
	"2026-02-16",
	"2026-04-03",
	"2026-05-25",
	"2026-06-19",
	"2026-07-03",
	"2026-09-07",
	"2026-11-26",
	"2026-12-25",
	// 2027 (2028-01-01 is a Saturday: not observed)
	"2027-01-01",
	"2027-01-18",
	"2027-02-15",
	"2027-03-26",
	"2027-05-31",
	"2027-06-18",
	"2027-07-05",
	"2027-09-06",
	"2027-11-25",
	"2027-12-24",
]);

/** Days the market closes at 13:00 ET. */
export const NYSE_EARLY_CLOSES: ReadonlySet<IsoDate> = new Set([
	"2018-07-03",
	"2018-11-23",
	"2018-12-24",
	"2019-07-03",
	"2019-11-29",
	"2019-12-24",
	"2020-11-27",
	"2020-12-24",
	"2021-11-26",
	"2022-11-25",
	"2023-07-03",
	"2023-11-24",
	"2024-07-03",
	"2024-11-29",
	"2024-12-24",
	"2025-07-03",
	"2025-11-28",
	"2025-12-24",
	"2026-11-27",
	"2026-12-24",
	"2027-11-26",
]);

function inRange(d: IsoDate): void {
	if (d < NYSE_FIRST || d > NYSE_LAST)
		throw new Error(
			`NYSE 休市表只覆盖 ${NYSE_FIRST} 到 ${NYSE_LAST}，${d} 不在其中；请更新 core/src/calendar/nyse.ts`,
		);
}

/** A weekday on which the NYSE is open (possibly closing early). */
export function isTradingDay(d: IsoDate): boolean {
	inRange(d);
	const wd = DateTime.fromISO(d, { zone: "utc" }).weekday;
	return wd <= 5 && !NYSE_HOLIDAYS.has(d);
}

/** The latest trading day on or before `onOrBefore`. */
export function lastTradingDay(onOrBefore: IsoDate): IsoDate {
	let d = onOrBefore;
	while (!isTradingDay(d)) d = addDays(d, -1);
	return d;
}

/** "13:00" on an early-close day, else null. */
export function earlyClose(d: IsoDate): "13:00" | null {
	inRange(d);
	return NYSE_EARLY_CLOSES.has(d) ? "13:00" : null;
}

/** Regular session in ET ("HH:MM"), or null when the market is closed all day. */
export function marketHours(
	d: IsoDate,
): { open: string; close: string } | null {
	if (!isTradingDay(d)) return null;
	return { open: "09:30", close: earlyClose(d) ?? "16:00" };
}
