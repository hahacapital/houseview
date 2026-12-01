import type { IsoDate, UtcString } from "@houseview/protocol";
import { DateTime } from "luxon";

export const ET = "America/New_York";
export type Clock = () => DateTime;

export function isoUtc(dt: DateTime): UtcString {
	return dt.toUTC().toFormat("yyyy-MM-dd'T'HH:mm:ss'Z'");
}

export function parseUtc(s: UtcString): DateTime {
	const dt = DateTime.fromFormat(s, "yyyy-MM-dd'T'HH:mm:ss'Z'", {
		zone: "utc",
	});
	if (!dt.isValid) throw new Error(`invalid UTC string: ${s}`);
	return dt;
}

/** Wall-clock `hhmm` ("HH:MM") on date `d` in New York, returned in UTC. */
export function atEt(d: IsoDate, hhmm: string): DateTime {
	const dt = DateTime.fromISO(`${d}T${hhmm}`, { zone: ET });
	if (!dt.isValid) throw new Error(`invalid ET time: ${d} ${hhmm}`);
	return dt.toUTC();
}

export function etDate(now: DateTime): IsoDate {
	return now.setZone(ET).toFormat("yyyy-MM-dd");
}

export function addDays(d: IsoDate, n: number): IsoDate {
	return DateTime.fromISO(d, { zone: "utc" })
		.plus({ days: n })
		.toFormat("yyyy-MM-dd");
}

/** Latest completed market-close date: today if ET time >= 16:00, else yesterday. */
export function stateDate(now: DateTime): IsoDate {
	const et = now.setZone(ET);
	const today = et.toFormat("yyyy-MM-dd");
	return et.hour >= 16 ? today : addDays(today, -1);
}
