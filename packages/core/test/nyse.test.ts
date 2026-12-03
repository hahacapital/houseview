import { DateTime } from "luxon";
import { expect, test } from "vitest";
import {
	earlyClose,
	isTradingDay,
	lastTradingDay,
	marketHours,
	NYSE_HOLIDAYS,
} from "../src/calendar/nyse.js";

test("spot checks from the NYSE holiday pages", () => {
	expect(isTradingDay("2025-01-09")).toBe(false); // Carter national day of mourning
	expect(isTradingDay("2026-06-19")).toBe(false); // Juneteenth
	expect(isTradingDay("2027-11-25")).toBe(false); // Thanksgiving
	expect(isTradingDay("2018-12-05")).toBe(false); // George H. W. Bush
	expect(isTradingDay("2026-12-03")).toBe(true);
	expect(isTradingDay("2026-12-05")).toBe(false); // Saturday
	expect(isTradingDay("2026-12-06")).toBe(false); // Sunday
});

test("lastTradingDay skips weekends and holidays", () => {
	expect(lastTradingDay("2026-07-04")).toBe("2026-07-02"); // Jul 3 is the observed holiday
	expect(lastTradingDay("2026-07-02")).toBe("2026-07-02");
	expect(lastTradingDay("2025-11-27")).toBe("2025-11-26");
	expect(lastTradingDay("2026-01-19")).toBe("2026-01-16");
});

test("early closes", () => {
	expect(earlyClose("2025-11-28")).toBe("13:00");
	expect(earlyClose("2026-12-24")).toBe("13:00");
	expect(earlyClose("2026-12-23")).toBeNull();
	expect(marketHours("2026-11-27")).toEqual({ open: "09:30", close: "13:00" });
	expect(marketHours("2026-11-26")).toBeNull();
	expect(marketHours("2026-12-03")).toEqual({ open: "09:30", close: "16:00" });
});

test("outside 2018-2027 throws so the table gets updated", () => {
	expect(() => isTradingDay("2028-01-03")).toThrow(/nyse\.ts/);
	expect(() => isTradingDay("2017-12-29")).toThrow(/nyse\.ts/);
	expect(() => lastTradingDay("2018-01-01")).toThrow(/nyse\.ts/);
});

// ---- cross-check the hand-written table against the holiday rules ----

const d = (y: number, m: number, day: number) =>
	DateTime.utc(y, m, day).toFormat("yyyy-MM-dd");
function nthWeekday(y: number, m: number, wd: number, n: number): string {
	let t = DateTime.utc(y, m, 1);
	while (t.weekday !== wd) t = t.plus({ days: 1 });
	return t.plus({ weeks: n - 1 }).toFormat("yyyy-MM-dd");
}
function lastWeekday(y: number, m: number, wd: number): string {
	let t = DateTime.utc(y, m, 1).endOf("month").startOf("day");
	while (t.weekday !== wd) t = t.minus({ days: 1 });
	return t.toFormat("yyyy-MM-dd");
}
function easter(y: number): DateTime {
	const a = y % 19;
	const b = Math.floor(y / 100);
	const c = y % 100;
	const dd = Math.floor(b / 4);
	const e = b % 4;
	const f = Math.floor((b + 8) / 25);
	const g = Math.floor((b - f + 1) / 3);
	const h = (19 * a + b - dd - g + 15) % 30;
	const i = Math.floor(c / 4);
	const k = c % 4;
	const l = (32 + 2 * e + 2 * i - h - k) % 7;
	const m = Math.floor((a + 11 * h + 22 * l) / 451);
	const month = Math.floor((h + l - 7 * m + 114) / 31);
	const day = ((h + l - 7 * m + 114) % 31) + 1;
	return DateTime.utc(y, month, day);
}
/** Saturday -> Friday, Sunday -> Monday; a Saturday New Year's Day is not observed. */
function observed(y: number, m: number, day: number): string | null {
	const t = DateTime.utc(y, m, day);
	if (t.weekday === 6) return m === 1 && day === 1 ? null : d(y, m, day - 1);
	if (t.weekday === 7) return t.plus({ days: 1 }).toFormat("yyyy-MM-dd");
	return t.toFormat("yyyy-MM-dd");
}

test("the table matches the holiday rules, plus the two mourning days", () => {
	const want: string[] = ["2018-12-05", "2025-01-09"];
	for (let y = 2018; y <= 2027; y++) {
		want.push(
			nthWeekday(y, 1, 1, 3),
			nthWeekday(y, 2, 1, 3),
			easter(y).minus({ days: 2 }).toFormat("yyyy-MM-dd"),
			lastWeekday(y, 5, 1),
			nthWeekday(y, 9, 1, 1),
			nthWeekday(y, 11, 4, 4),
		);
		for (const [m, day] of [
			[1, 1],
			[7, 4],
			[12, 25],
		] as const) {
			const o = observed(y, m, day);
			if (o !== null) want.push(o);
		}
		if (y >= 2022) {
			const o = observed(y, 6, 19);
			if (o !== null) want.push(o);
		}
	}
	expect([...NYSE_HOLIDAYS].sort()).toEqual(want.sort());
});
