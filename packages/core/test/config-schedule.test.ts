import { DateTime } from "luxon";
import { describe, expect, test } from "vitest";
import {
	checkCron,
	describeCron,
	firesBetween,
	nextFires,
} from "../src/config/schedule.js";

const fmt = (d: DateTime) => d.toFormat("yyyy-MM-dd HH:mm ccc");

describe("nextFires", () => {
	test("weekdays 08:00 in Shanghai from a Friday 09:00 are next Monday and Tuesday", () => {
		const from = DateTime.fromISO("2026-12-04T09:00", {
			zone: "Asia/Shanghai",
		});
		const r = nextFires("0 8 * * 1-5", "Asia/Shanghai", from, 2);
		expect(r.map(fmt)).toEqual([
			"2026-12-07 08:00 Mon",
			"2026-12-08 08:00 Tue",
		]);
		expect(r[0]?.zoneName).toBe("Asia/Shanghai");
	});

	test("DST spring-forward day: a 02:30 daily job runs at 03:00, once", () => {
		// America/New_York skips 02:00–03:00 on 2027-03-14. croner runs a
		// fixed-time job that falls in the gap at the first valid time after
		// it (03:00), not shifted by the gap's length (03:30).
		const from = DateTime.fromISO("2027-03-13T12:00", {
			zone: "America/New_York",
		});
		const r = nextFires("30 2 * * *", "America/New_York", from, 3);
		expect(r.map(fmt)).toEqual([
			"2027-03-14 03:00 Sun",
			"2027-03-15 02:30 Mon",
			"2027-03-16 02:30 Tue",
		]);
	});

	test("DST fall-back day: a 01:30 daily job runs once", () => {
		const from = DateTime.fromISO("2027-11-06T12:00", {
			zone: "America/New_York",
		});
		const r = nextFires("30 1 * * *", "America/New_York", from, 2);
		expect(r.map(fmt)).toEqual([
			"2027-11-07 01:30 Sun",
			"2027-11-08 01:30 Mon",
		]);
	});
});

describe("firesBetween", () => {
	test("is (a, b]: a fire exactly at a is excluded, one at b included", () => {
		const a = DateTime.fromISO("2026-12-07T08:00", { zone: "Asia/Shanghai" });
		const b = a.plus({ days: 1 });
		const r = firesBetween("0 8 * * *", "Asia/Shanghai", a, b);
		expect(r.map(fmt)).toEqual(["2026-12-08 08:00 Tue"]);
	});

	test("empty when nothing is due", () => {
		const a = DateTime.fromISO("2026-12-07T08:01", { zone: "UTC" });
		expect(firesBetween("0 8 * * *", "UTC", a, a.plus({ hours: 2 }))).toEqual(
			[],
		);
	});
});

describe("describeCron", () => {
	test.each([
		["0 8 * * 1-5", "工作日 08:00"],
		["30 18 * * *", "每天 18:30"],
		["0 9 * * 1", "每周一 09:00"],
		["5 7 * * 0", "每周日 07:05"],
		["0 7 * * 6,0", "每周六、日 07:00"],
		["*/15 * * * *", "每 15 分钟"],
		["0 8 1 * *", "0 8 1 * *"],
	])("%s → %s", (cron, text) => {
		expect(describeCron(cron)).toBe(text);
	});
});

describe("checkCron", () => {
	test("rejects bad expressions with a Chinese message", () => {
		expect(() => checkCron("61 8 * * *")).toThrow(/cron/);
		expect(() => checkCron("0 8 * *")).toThrow(/5 段/);
		expect(() => checkCron("0 0 8 * * *")).toThrow(/5 段/);
		expect(() => checkCron("0 8 * * 1-5")).not.toThrow();
	});
});
