import {
	altSeriesId,
	type ConnectorSpec,
	type IsoDate,
	type Observation,
	type UtcString,
	zAltObservation,
} from "@houseview/protocol";
import { addDays, atEt, isoUtc } from "../time.js";

export interface NormalizedRows {
	observations: Observation[];
	/** Chinese, one per kind of problem; never quotes the rows themselves. */
	errors: string[];
	rejected: number;
}

const MAX_ERRORS = 20;

/**
 * Turn a connector's output lines into observations for series.sqlite.
 *
 * available_at is when the value was public: the line's own, or obs_date +
 * release_lag_days at 00:00 New York. Either way it is capped at `fetchedAt`
 * (we saw it then, so it was public by then), which also keeps a lag from
 * hiding data we already hold. Rejected: undeclared series, obs_date after
 * `today`, available_at before the obs_date began, and a second line for the
 * same (series, obs_date, vintage).
 */
export function normalizeRows(
	rows: unknown[],
	spec: ConnectorSpec,
	fetchedAt: UtcString,
	today: IsoDate,
): NormalizedRows {
	const lag = new Map(spec.series.map((s) => [s.id, s.release_lag_days]));
	const problems = new Map<string, { first: number; n: number }>();
	const note = (i: number, why: string) => {
		const p = problems.get(why);
		if (p) p.n++;
		else problems.set(why, { first: i + 1, n: 1 });
	};
	const seen = new Set<string>();
	const observations: Observation[] = [];
	rows.forEach((raw, i) => {
		const r = zAltObservation.safeParse(raw);
		if (!r.success) {
			const fields = [
				...new Set(r.error.issues.map((x) => String(x.path[0] ?? "(整行)"))),
			]
				.slice(0, 5)
				.join("、");
			note(i, `格式不对（${fields}）`);
			return;
		}
		const o = r.data;
		const prefix = altSeriesId(spec.id, "");
		const short = o.series_id.startsWith(prefix)
			? o.series_id.slice(prefix.length)
			: o.series_id;
		const lagDays = lag.get(short);
		if (lagDays === undefined) {
			note(i, "series_id 不是 spec 里声明的序列");
			return;
		}
		if (o.obs_date > today) {
			note(i, "obs_date 晚于今天");
			return;
		}
		const dayStart = isoUtc(atEt(o.obs_date, "00:00"));
		let availableAt =
			o.available_at ?? isoUtc(atEt(addDays(o.obs_date, lagDays), "00:00"));
		if (availableAt < dayStart) {
			note(i, "available_at 早于 obs_date 当天（美东 0 点）");
			return;
		}
		if (availableAt > fetchedAt) availableAt = fetchedAt;
		const seriesId = altSeriesId(spec.id, short);
		const vintage = o.vintage ?? "";
		const key = `${seriesId}\0${o.obs_date}\0${vintage}`;
		if (seen.has(key)) {
			note(i, "同一序列、同一 obs_date、同一 vintage 重复出现");
			return;
		}
		seen.add(key);
		observations.push({
			seriesId,
			obsDate: o.obs_date,
			availableAt,
			value: o.value,
			vintage,
			fetchedAt,
		});
	});
	const errors = [...problems]
		.slice(0, MAX_ERRORS)
		.map(([why, p]) =>
			p.n === 1
				? `第 ${p.first} 条输出：${why}`
				: `第 ${p.first} 条起共 ${p.n} 条输出：${why}`,
		);
	return {
		observations,
		errors,
		rejected: rows.length - observations.length,
	};
}
