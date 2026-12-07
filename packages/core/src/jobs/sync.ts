import { existsSync } from "node:fs";
import { join } from "node:path";
import type { IsoDate, ReconcileResult, UtcString } from "@houseview/protocol";
import type { DateTime } from "luxon";
import { lastTradingDay } from "../calendar/nyse.js";
import {
	type Connector,
	PartialFetchError,
	runConnector,
} from "../connectors/base.js";
import { runEventConnector } from "../connectors/events.js";
import { FredAlfred } from "../connectors/macro/fred.js";
import { CoinbaseDaily } from "../connectors/market/coinbase.js";
import { YahooDaily } from "../connectors/market/yahoo.js";
import { MockSnapTradeClient } from "../connectors/mock-snaptrade/client.js";
import { generate } from "../connectors/mock-snaptrade/generator.js";
import {
	type PriceSource,
	SeriesPriceSource,
} from "../connectors/mock-snaptrade/prices.js";
import {
	loadScript,
	type ScenarioScript,
	scenarioPath,
	scriptSymbols,
} from "../connectors/mock-snaptrade/script.js";
import {
	DEFAULT_MACRO,
	type defaultConnectors,
	defaultEventConnectors,
} from "../connectors/registry.js";
import { runDailyReconcile } from "../ledger/reconcile.js";
import { type SyncReport, syncBrokerage } from "../ledger/sync.js";
import { MissingSecret, type SecretProvider } from "../secrets.js";
import type { EventStore } from "../store/events.js";
import type { Ledger } from "../store/ledger.js";
import type { SeriesStore } from "../store/series.js";
import {
	addDays,
	type Clock,
	etDate,
	isoUtc,
	parseUtc,
	stateDate,
} from "../time.js";

/**
 * The write jobs `series fetch`, `news fetch`, `calendar fetch` and `mock sync`
 * (plan 6 E1). The CLI runs them when no daemon is running; otherwise the
 * daemon runs them (jobs.run, the scheduler's daily chain).
 */
export interface SyncDeps {
	home: string;
	series: SeriesStore;
	events: EventStore;
	ledger: Ledger;
	secrets: SecretProvider;
	clock: Clock;
	/** Series connectors (default: one per symbol or FRED id, see seriesConnectors). */
	connectors?: typeof defaultConnectors;
	eventConnectors?: typeof defaultEventConnectors;
	/** Where "skipping X" warnings go (CLI: stderr; daemon: its log). */
	warn?: (message: string) => void;
}

/** One connector's outcome. `since` is shown when it was worked out per connector. */
export interface SyncResult {
	connector: string;
	since?: IsoDate;
	added?: number;
	error?: string;
}

/** A brand-new series is fetched from this many days back. */
export const NEW_SERIES_DAYS = 400;
/** News is fetched from this many days back unless asked otherwise. */
export const NEWS_DAYS = 3;
/** The earnings calendar is fetched this many days ahead. */
export const CALENDAR_DAYS = 30;

export const mockScenarioPath = (home: string) =>
	join(home, "mock", "scenario.yaml");

/** The mock copy if present, else the built-in baseline. */
export const defaultScenarioPath = (home: string) =>
	existsSync(mockScenarioPath(home))
		? mockScenarioPath(home)
		: scenarioPath("baseline");

/** `houseview mock sync` without `mock init`. */
export class NoMockScenario extends Error {
	constructor(readonly path: string) {
		super(`no scenario at ${path}; run: houseview mock init`);
		this.name = "NoMockScenario";
	}
}

/**
 * The latest closes are not stored yet; the scheduler retries 30 minutes
 * later, at most 6 times (plan 6 〔我定〕16).
 */
export class ClosesNotYetAvailable extends Error {
	constructor(readonly missing: string[]) {
		super(
			`the series store has no ${missing.join(" and no ")} yet; run \`houseview series fetch --since <date>\` first, then mock sync`,
		);
		this.name = "ClosesNotYetAvailable";
	}
}

function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** Wrap a connector under another id (per-symbol connectors report as "yahoo:JPM"). */
function named(c: Connector, id: string): Connector {
	return {
		id,
		series: () => c.series(),
		fetch: (since, until) => c.fetch(since, until),
		normalize: (rows, fetchedAt) => c.normalize(rows, fetchedAt),
		test: () => c.test(),
	};
}

/**
 * The default sources split one connector per symbol (or FRED id), so each can
 * start from its own last stored date. Same signature as defaultConnectors.
 */
export function seriesConnectors(
	script: ScenarioScript,
	secrets: SecretProvider,
	now: Clock,
	extra?: { symbols?: string[]; fred?: string[] },
	warn: (m: string) => void = () => {},
): Connector[] {
	const { equities: scripted, crypto } = scriptSymbols(script);
	const equities = [
		...new Set([...scripted, ...(extra?.symbols ?? [])]),
	].sort();
	const out: Connector[] = [
		...equities.map((s) => named(new YahooDaily([s], now), `yahoo:${s}`)),
		...crypto.map((s) =>
			named(new CoinbaseDaily([`${s}-USD`], now), `coinbase:${s}-USD`),
		),
	];
	try {
		secrets.get("fred", "fred");
		const ids = [
			...new Set([...DEFAULT_MACRO.map((m) => m.id), ...(extra?.fred ?? [])]),
		];
		out.push(
			...ids.map((id) =>
				named(new FredAlfred([id], secrets, now), `fred:${id}`),
			),
		);
	} catch (e) {
		if (!(e instanceof MissingSecret)) throw e;
		warn(
			'no FRED key (Vault entry "fred" granted to fred, or FRED_API_KEY); skipping FRED macro series',
		);
	}
	return out;
}

/**
 * The last stored obs_date of a connector's series, the earliest across them
 * (event series such as splits are ignored); null when any is brand new.
 */
function resumeDate(
	c: Connector,
	store: SeriesStore,
	now: DateTime,
): IsoDate | null {
	const asOf = isoUtc(now);
	const start = addDays(now.toUTC().toFormat("yyyy-MM-dd"), -1000);
	let min: IsoDate | null = null;
	for (const m of c.series()) {
		if (m.freq === "E") continue;
		const pts = store.query([m.id], asOf, start)[m.id] ?? [];
		const last = pts.at(-1)?.obsDate;
		if (last === undefined) return null;
		if (min === null || last < min) min = last;
	}
	return min;
}

/**
 * Fetch the default series sources. Without `since`, each connector starts
 * from its series' last stored obs_date (re-covering that day), a new one
 * from today − 400 days. A failing connector does not stop the others.
 */
export async function syncSeries(
	deps: SyncDeps,
	o: {
		since?: IsoDate;
		until?: IsoDate;
		symbols?: string[];
		fred?: string[];
	} = {},
): Promise<SyncResult[]> {
	const extra = {
		...(o.symbols ? { symbols: o.symbols } : {}),
		...(o.fred ? { fred: o.fred } : {}),
	};
	const script = loadScript(defaultScenarioPath(deps.home));
	const connectors = deps.connectors
		? deps.connectors(script, deps.secrets, deps.clock, extra)
		: seriesConnectors(script, deps.secrets, deps.clock, extra, deps.warn);
	const results: SyncResult[] = [];
	for (const c of connectors) {
		const now = deps.clock();
		let since = o.since;
		let shown: IsoDate | undefined;
		if (since === undefined) {
			since =
				resumeDate(c, deps.series, now) ??
				addDays(now.toUTC().toFormat("yyyy-MM-dd"), -NEW_SERIES_DAYS);
			shown = since;
		}
		const base = { connector: c.id, ...(shown ? { since: shown } : {}) };
		try {
			results.push({
				...base,
				added: await runConnector(c, deps.series, since, o.until, now),
			});
		} catch (e) {
			results.push({
				...base,
				...(e instanceof PartialFetchError && e.added !== undefined
					? { added: e.added }
					: {}),
				error: errorMessage(e),
			});
		}
	}
	return results;
}

/**
 * Fetch news (default from now − 3 days) and/or the earnings calendar
 * (default today ET to +30 days). `symbols` narrows the sources to these
 * (the event scan passes the watched symbols).
 */
export async function syncEvents(
	deps: SyncDeps,
	o: {
		kind?: "news" | "calendar";
		since?: IsoDate;
		until?: IsoDate;
		symbols?: { equities: string[]; crypto: string[] };
	} = {},
): Promise<SyncResult[]> {
	const symbols =
		o.symbols ?? scriptSymbols(loadScript(defaultScenarioPath(deps.home)));
	const connectors = (deps.eventConnectors ?? defaultEventConnectors)(
		symbols,
		deps.secrets,
		deps.clock,
	).filter((c) => o.kind === undefined || c.kind === o.kind);
	const results: SyncResult[] = [];
	for (const c of connectors) {
		const now = deps.clock();
		const since =
			o.since ??
			(c.kind === "news"
				? addDays(now.toUTC().toFormat("yyyy-MM-dd"), -NEWS_DAYS)
				: etDate(now));
		const until =
			o.until ??
			(c.kind === "calendar" ? addDays(etDate(now), CALENDAR_DAYS) : undefined);
		try {
			const r = await runEventConnector(c, deps.events, since, until, now);
			results.push({ connector: c.id, added: r[c.kind] });
		} catch (e) {
			results.push({
				connector: c.id,
				...(e instanceof PartialFetchError && e.added !== undefined
					? { added: e.added }
					: {}),
				error: errorMessage(e),
			});
		}
	}
	return results;
}

/**
 * The generator decides each day from the prices visible now, so running it
 * before that day's closes are stored would write a history that changes
 * once they arrive. Refuses unless a close is stored for the latest NYSE
 * trading day <= stateDate(now) (some equity) and for the previous UTC day
 * (some crypto).
 */
export function requireLatestCloses(
	script: ScenarioScript,
	prices: PriceSource,
	now: DateTime,
): void {
	const { equities, crypto } = scriptSymbols(script);
	const missing: string[] = [];
	if (equities.length > 0) {
		const d = lastTradingDay(stateDate(now));
		if (!equities.some((s) => prices.rawClose(s, d) !== null))
			missing.push(`an equity close for ${d}`);
	}
	if (crypto.length > 0) {
		const d = addDays(now.toUTC().toFormat("yyyy-MM-dd"), -1);
		if (!crypto.some((s) => prices.rawClose(s, d) !== null))
			missing.push(`a crypto close for ${d} (UTC)`);
	}
	if (missing.length > 0) throw new ClosesNotYetAvailable(missing);
}

/**
 * The daemon's snapshot stamp: the second after the write instant, and after
 * the day's newest version, so a read made during the sync never sees the
 * version land in its past and two syncs in one second are two versions.
 */
export function writeInstantStamp(
	ledger: Ledger,
	clock: Clock,
): (stateDate: IsoDate) => UtcString {
	return (sd) => {
		let t = clock().toUTC().startOf("second").plus({ seconds: 1 });
		const newest = ledger.snapshotVersions(sd).at(-1);
		if (newest !== undefined && isoUtc(t) <= newest)
			t = parseUtc(newest).plus({ seconds: 1 });
		return isoUtc(t);
	};
}

/**
 * `mock sync`: generate the mock brokerage up to stateDate(now), sync it into
 * the ledger, then reconcile. Throws NoMockScenario, ClosesNotYetAvailable,
 * or the ledger's refusal of an out-of-order version.
 */
export async function syncMock(
	deps: SyncDeps,
	now: DateTime,
	o: { stamp?: (stateDate: IsoDate) => UtcString } = {},
): Promise<{ sync: SyncReport; reconcile: ReconcileResult | null }> {
	const file = mockScenarioPath(deps.home);
	if (!existsSync(file)) throw new NoMockScenario(file);
	const script = loadScript(file);
	const prices = new SeriesPriceSource(deps.series, isoUtc(now), script);
	requireLatestCloses(script, prices, now);
	const state = generate(script, prices, stateDate(now));
	const sync = await syncBrokerage(
		new MockSnapTradeClient(state, prices, () => now),
		deps.ledger,
		now,
		o.stamp ? { stamp: o.stamp } : {},
	);
	const reconcile = runDailyReconcile(deps.ledger, now, prices);
	return { sync, reconcile };
}
