import { DateTime } from "luxon";
import { expect, test } from "vitest";
import {
	addDays,
	atEt,
	etDate,
	isoUtc,
	parseUtc,
	stateDate,
} from "../src/time.js";

test("atEt handles DST", () => {
	expect(isoUtc(atEt("2026-01-05", "16:00"))).toBe("2026-01-05T21:00:00Z");
	expect(isoUtc(atEt("2026-07-06", "16:00"))).toBe("2026-07-06T20:00:00Z");
});

test("stateDate", () => {
	expect(stateDate(atEt("2026-03-10", "15:59"))).toBe("2026-03-09");
	expect(stateDate(atEt("2026-03-10", "16:00"))).toBe("2026-03-10");
});

test("parseUtc / isoUtc roundtrip, etDate, addDays", () => {
	const dt = parseUtc("2026-01-05T21:00:00Z");
	expect(dt.zoneName).toBe("UTC");
	expect(isoUtc(dt)).toBe("2026-01-05T21:00:00Z");
	expect(etDate(DateTime.fromISO("2026-01-06T02:00:00Z"))).toBe("2026-01-05");
	expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
	expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
});
