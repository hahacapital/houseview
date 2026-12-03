import {
	type IsoDate,
	makeRef,
	type Ref,
	type UtcString,
} from "@houseview/protocol";
import { isTradingDay, lastTradingDay, marketHours } from "../calendar/nyse.js";
import { scheduleZone } from "../config/cost.js";
import { fetchIntradayQuote } from "../connectors/market/yahoo.js";
import {
	loadScript,
	scriptSymbols,
} from "../connectors/mock-snaptrade/script.js";
import type { DaemonServices } from "../daemon/services.js";
import type { IntradayFetch, JobEnv, JobResult } from "../jobs/registry.js";
import { defaultScenarioPath, syncEvents } from "../jobs/sync.js";
import type { InboxRow } from "../state/queues.js";
import type { Job } from "../state/store.js";
import { addDays, ET, etDate, isoUtc } from "../time.js";
import { type AlertMessage, fmtNum, type NumRef } from "./push.js";

/**
 * One screening hit (plan 6 E4), written to the inbox as source `event` under
 * its key: `move:<SYM>:<date>:<up|down>`, `news:<news_id>`,
 * `earnings:<SYM>:<date>`. The fixed-format alert is title/body/refs; an
 * event_wake run (part F) gets `prompt`.
 */
export interface EventHit {
	/** The inbox event key; the same event never alerts twice. */
	key: string;
	type: "move" | "news" | "earnings";
	symbol: string;
	date: IsoDate;
	title: string;
	body: string;
	refs: NumRef[];
	/** The event, described for the agent woken to look at it. */
	prompt: string;
}

/** Instant of the previous scan; news stored since then is new. */
const LAST_SCAN = "event_scan:last";

interface Watch {
	equities: string[];
	crypto: string[];
	/** Symbols actually held (news and earnings only look at these). */
	held: Set<string>;
}

/** Held symbols from the newest snapshot, plus event_alerts.symbols. */
function watchList(svc: DaemonServices, extra: string[]): Watch {
	const ledger = svc.ctx.ledger;
	const crypto = new Set<string>();
	const equities = new Set<string>();
	const held = new Set<string>();
	const date = ledger.snapshotDates().at(-1);
	const snaps = date === undefined ? [] : (ledger.readSnapshot(date) ?? []);
	for (const s of snaps)
		for (const p of s.positions) {
			if (p.kind === "cash" || p.units.lte(0)) continue;
			held.add(p.symbol);
			(p.kind === "crypto" ? crypto : equities).add(p.symbol);
		}
	let scripted: Set<string>;
	try {
		scripted = new Set(
			scriptSymbols(loadScript(defaultScenarioPath(svc.runtime.home))).crypto,
		);
	} catch {
		scripted = new Set();
	}
	for (const s of extra) {
		if (crypto.has(s) || equities.has(s)) continue;
		(scripted.has(s) ? crypto : equities).add(s);
	}
	return {
		equities: [...equities].sort(),
		crypto: [...crypto].sort(),
		held,
	};
}

/** Whether `now` is inside the US regular session (early closes at 13:00). */
export function usMarketOpen(
	now: ReturnType<DaemonServices["runtime"]["clock"]>,
): boolean {
	const et = now.setZone(ET);
	const d = et.toFormat("yyyy-MM-dd");
	const h = isTradingDay(d) ? marketHours(d) : null;
	if (h === null) return false;
	const hhmm = et.toFormat("HH:mm");
	return hhmm >= h.open && hhmm < h.close;
}

function closeRef(
	svc: DaemonServices,
	seriesId: string,
	obsDate: IsoDate,
	asOf: UtcString,
): { value: number; ref: Ref } | null {
	const pt = (
		svc.ctx.series.query([seriesId], asOf, obsDate, obsDate)[seriesId] ?? []
	).find((p) => p.obsDate === obsDate);
	if (pt?.value == null) return null;
	return {
		value: pt.value,
		ref: makeRef({
			kind: "series",
			seriesId,
			obsDate,
			vintage: pt.vintage,
			asOf,
		}),
	};
}

/** Store the quote in `intraday:<SYM>` (〔我定〕14): obs_date today, vintage the fetch instant. */
function storeIntraday(
	svc: DaemonServices,
	symbol: string,
	obsDate: IsoDate,
	price: number,
	fetchedAt: UtcString,
): Ref {
	const seriesId = `intraday:${symbol}`;
	svc.ctx.series.upsertSeries({
		id: seriesId,
		name: `${symbol} intraday price (delayed)`,
		source: "yahoo",
		unit: "USD",
		freq: "D",
		connectorHash: "",
		license: "",
	});
	svc.ctx.series.addObservations([
		{
			seriesId,
			obsDate,
			availableAt: fetchedAt,
			value: price,
			vintage: fetchedAt,
			fetchedAt,
		},
	]);
	return makeRef({
		kind: "series",
		seriesId,
		obsDate,
		vintage: fetchedAt,
		asOf: fetchedAt,
	});
}

async function priceMoves(
	svc: DaemonServices,
	env: JobEnv,
	watch: Watch,
	movePct: number,
	usOpen: boolean,
): Promise<{ hits: EventHit[]; errors: string[] }> {
	const fetch: IntradayFetch = env.intraday ?? fetchIntradayQuote;
	const hits: EventHit[] = [];
	const errors: string[] = [];
	const list = [
		...(usOpen ? watch.equities.map((s) => ({ s, crypto: false })) : []),
		...watch.crypto.map((s) => ({ s, crypto: true })),
	];
	for (const { s, crypto } of list) {
		try {
			const q = await fetch(crypto ? `${s}-USD` : s);
			const now = svc.runtime.clock();
			const fetchedAt = isoUtc(now);
			const today = crypto ? now.toUTC().toFormat("yyyy-MM-dd") : etDate(now);
			const priceRef = storeIntraday(svc, s, today, q.price, fetchedAt);
			const prevDate = crypto
				? addDays(today, -1)
				: lastTradingDay(addDays(today, -1));
			const prev = closeRef(
				svc,
				crypto ? `coinbase:${s}-USD:close` : `yahoo:${s}:close_raw`,
				prevDate,
				fetchedAt,
			);
			if (prev === null || prev.value === 0) {
				errors.push(`${s}：没有 ${prevDate} 的收盘价`);
				continue;
			}
			const pct = (q.price / prev.value - 1) * 100;
			if (Math.abs(pct) < movePct) continue;
			const dir = pct > 0 ? "up" : "down";
			const word = pct > 0 ? "涨" : "跌";
			const dayKey = etDate(now);
			hits.push({
				key: `move:${s}:${dayKey}:${dir}`,
				type: "move",
				symbol: s,
				date: dayKey,
				title: `${s} 盘中${word} ${fmtNum(Math.abs(pct))}%`,
				body: `${s} 盘中价 ${fmtNum(q.price, 4)}（Yahoo 报价，有延迟），${prevDate} 收盘 ${fmtNum(prev.value, 4)}，变动 ${fmtNum(pct)}%（阈值 ${fmtNum(movePct)}%）。这是事件提醒，不是买卖建议。`,
				refs: [
					{ value: q.price, ref: priceRef },
					{ value: prev.value, ref: prev.ref },
					{
						value: pct,
						formula: "(a / b - 1) * 100",
						inputs: [priceRef, prev.ref],
					},
				],
				prompt: `${s} 盘中价 ${q.price}，比 ${prevDate} 收盘 ${prev.value} 变动 ${fmtNum(pct)}%，超过事件提醒阈值 ${movePct}%。`,
			});
		} catch (e) {
			errors.push(`${s}：${e instanceof Error ? e.message : String(e)}`);
		}
	}
	return { hits, errors };
}

const TIME_OF_DAY = { pre: "盘前", post: "盘后", unknown: "时间未知" } as const;

/**
 * Job `event_scan` (plan 6 E4, S9), every 15 minutes while
 * push.yaml event_alerts.enabled: price moves past `move_pct` against the
 * previous close (US equities only in the regular session, crypto always),
 * news newly stored that names a holding, and holdings reporting earnings
 * today. Each hit goes to the inbox under its event key, so it alerts once.
 */
export async function eventScanJob(
	svc: DaemonServices,
	_job: Job,
	env: JobEnv,
): Promise<JobResult> {
	const cfg = svc.config?.config();
	const alerts = cfg?.push.event_alerts;
	if (!alerts?.enabled) return { status: "succeeded", detail: "事件提醒没开" };
	const scanAt = svc.runtime.clock();
	const asOf = isoUtc(scanAt);
	const today = etDate(scanAt);
	const watch = watchList(svc, alerts.symbols ?? []);
	const usOpen = usMarketOpen(scanAt);
	const { hits, errors } = await priceMoves(
		svc,
		env,
		watch,
		alerts.move_pct,
		usOpen,
	);

	// News: fetch for the watched symbols, then what was stored since the last scan.
	const since = svc.state.kvGet(LAST_SCAN) ?? asOf;
	if (watch.equities.length + watch.crypto.length > 0) {
		const rs = await syncEvents(env.sync, {
			kind: "news",
			symbols: { equities: watch.equities, crypto: watch.crypto },
		});
		for (const r of rs)
			if (r.error) errors.push(`${r.connector}：${r.error.slice(0, 200)}`);
	}
	const held = [...watch.held];
	if (held.length > 0) {
		const now = isoUtc(svc.runtime.clock());
		const news = svc.ctx.events.queryNews({
			symbols: held,
			since: isoUtc(scanAt.minus({ days: 7 })),
			asOf: now,
			limit: 200,
		});
		for (const n of news) {
			if (n.fetchedAt < since) continue;
			const named = n.symbols.filter((s) => watch.held.has(s));
			if (named.length === 0) continue;
			hits.push({
				key: `news:${n.id}`,
				type: "news",
				symbol: named[0] as string,
				date: today,
				title: `持仓新闻：${named.join("、")}`,
				body: `${n.title}\n（${n.source}，提到持仓 ${named.join("、")}）`,
				refs: [
					{ value: n.title, ref: makeRef({ kind: "news", newsId: n.id }) },
				],
				prompt: `新闻点名了持仓 ${named.join("、")}：${n.title}`,
			});
		}
		// Earnings today; the first scan of the day (before the open) hits.
		const cal = svc.ctx.events.queryCalendar({
			symbols: held.filter((s) => !watch.crypto.includes(s)),
			start: today,
			end: today,
			asOf: now,
		});
		for (const e of cal) {
			const refs: NumRef[] = [];
			let eps = "";
			if (e.epsForecast !== null) {
				refs.push({
					value: e.epsForecast,
					ref: makeRef({
						kind: "cal",
						eventId: e.id,
						field: "epsForecast",
						asOf: now,
					}),
				});
				eps = `，EPS 预期 ${fmtNum(e.epsForecast, 4)}`;
			}
			hits.push({
				key: `earnings:${e.symbol}:${e.eventDate}`,
				type: "earnings",
				symbol: e.symbol,
				date: e.eventDate,
				title: `${e.symbol} 今天发布财报`,
				body: `持仓 ${e.symbol} 今天（${e.eventDate}，${TIME_OF_DAY[e.timeOfDay]}）发布财报${eps}。`,
				refs,
				prompt: `持仓 ${e.symbol} 今天（${e.eventDate}，${TIME_OF_DAY[e.timeOfDay]}）发布财报。`,
			});
		}
	}

	let written = 0;
	svc.state.transaction(() => {
		for (const h of hits) if (svc.state.inboxPut("event", h.key, h)) written++;
		svc.state.kvSet(LAST_SCAN, asOf);
	});
	if (errors.length > 0) env.log({ job: "event_scan", errors });
	return {
		status: "succeeded",
		detail: `关注 ${watch.equities.length + watch.crypto.length} 个标的${usOpen ? "" : "（美股休市）"}，新事件 ${written} 条${errors.length ? `，${errors.length} 个错误` : ""}`,
	};
}

/** Today's woken event keys, in the schedules zone. */
const wakeKey = (date: IsoDate) => `event_wake:${date}`;

/**
 * An `event` inbox row: wake an agent (job `event_wake`, run by part F) while
 * today's wake-ups are under limits.daily_wakeups and a runner is there;
 * otherwise push the fixed-format alert (〔我定〕8).
 */
export function handleEventHit(
	svc: DaemonServices,
	row: InboxRow,
	env: JobEnv,
	runnerAvailable: boolean,
): void {
	const hit = row.payload as EventHit;
	const st = svc.state;
	const cfg = svc.config?.config();
	const limit = cfg?.limits.daily_wakeups ?? 10;
	const zone = cfg
		? scheduleZone(cfg, svc.config?.localZone ?? "UTC")
		: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	const date = svc.runtime.clock().setZone(zone).toFormat("yyyy-MM-dd");
	if (runnerAvailable) {
		const woke = st.transaction(() => {
			const list = JSON.parse(st.kvGet(wakeKey(date)) ?? "[]") as string[];
			const seen = list.includes(row.eventKey);
			if (!seen && list.length >= limit) return false;
			st.enqueueJob({
				kind: "event_wake",
				key: `event:${row.eventKey}`,
				payload: { trigger: "event", event_key: row.eventKey, event: hit },
				maxAttempts: 1,
			});
			if (!seen)
				st.kvSet(wakeKey(date), JSON.stringify([...list, row.eventKey]));
			return true;
		});
		if (woke) return;
	}
	const m: AlertMessage = {
		kind: "event",
		title: hit.title,
		body: hit.body,
		refs: hit.refs,
	};
	env.push.enqueue(m, `event:${row.eventKey}`, { countsTowardCap: true });
}
