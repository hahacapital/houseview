import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	addDays,
	defaultConnectors,
	defaultEventConnectors,
	EnvSecretProvider,
	EventStore,
	ensureLayout,
	etDate,
	exportSnapshot,
	generate,
	houseviewHome,
	isoUtc,
	Ledger,
	loadScript,
	MockSnapTradeClient,
	PartialFetchError,
	type PriceSource,
	parseUtc,
	runConnector,
	runDailyReconcile,
	runEventConnector,
	type ScenarioName,
	type ScenarioScript,
	SeriesPriceSource,
	SqliteSeriesStore,
	scenarioPath,
	scriptSymbols,
	stateDate,
	syncBrokerage,
} from "@houseview/core";
import { zIsoDate } from "@houseview/protocol";
import { Command, CommanderError, Option } from "commander";
import { DateTime } from "luxon";

type Env = Record<string, string | undefined>;
type Out = (text: string) => void;

const seriesDb = (home: string) => join(home, "series", "series.sqlite");
const mockScenario = (home: string) => join(home, "mock", "scenario.yaml");
const json = (x: unknown) => JSON.stringify(x, null, 2);
/** The scenario commands default to: the mock copy if present, else the built-in baseline. */
const defaultScenario = (home: string) =>
	existsSync(mockScenario(home))
		? mockScenario(home)
		: scenarioPath("baseline");

function isoDate(s: string): string {
	return zIsoDate.parse(s);
}

function utc(s: string): ReturnType<typeof parseUtc> {
	return parseUtc(s);
}

/**
 * The generator decides each day from the prices visible now, so running it
 * before that day's closes are stored would write a history that changes
 * once they arrive. Refuses unless a close is stored for the latest weekday
 * <= stateDate(now) (some equity) and for the previous UTC day (some crypto).
 */
function requireLatestCloses(
	script: ScenarioScript,
	prices: PriceSource,
	now: DateTime,
): void {
	const { equities, crypto } = scriptSymbols(script);
	const missing: string[] = [];
	if (equities.length > 0) {
		let d = stateDate(now);
		while (DateTime.fromISO(d, { zone: "utc" }).weekday > 5) d = addDays(d, -1);
		if (!equities.some((s) => prices.rawClose(s, d) !== null)) {
			missing.push(`an equity close for ${d}`);
		}
	}
	if (crypto.length > 0) {
		const d = addDays(now.toUTC().toFormat("yyyy-MM-dd"), -1);
		if (!crypto.some((s) => prices.rawClose(s, d) !== null)) {
			missing.push(`a crypto close for ${d} (UTC)`);
		}
	}
	if (missing.length > 0) {
		throw new Error(
			`the series store has no ${missing.join(" and no ")} yet; run \`houseview series fetch --since <date>\` first, then mock sync`,
		);
	}
}

/** Builds and runs the CLI. Output goes through `out`; failures throw. */
export async function run(
	argv: string[],
	env: Env = process.env,
	out: Out = (s) => process.stdout.write(`${s}\n`),
	deps: {
		connectors?: typeof defaultConnectors;
		eventConnectors?: typeof defaultEventConnectors;
	} = {},
): Promise<void> {
	// An empty value must never silently fall back to the real home.
	if (env.HOUSEVIEW_HOME === "") {
		throw new Error("HOUSEVIEW_HOME is set but empty");
	}
	const home = env.HOUSEVIEW_HOME ?? houseviewHome();
	const program = new Command("houseview").exitOverride();
	program.configureOutput({
		writeOut: (s) => process.stdout.write(s),
		writeErr: (s) => process.stderr.write(s),
	});

	program
		.command("init")
		.description("create the HOUSEVIEW_HOME directory layout")
		.action(() => {
			ensureLayout(home);
			out(home);
		});

	const series = program.command("series").description("market and macro data");
	series
		.command("fetch")
		.description("fetch the default sources into the series store")
		.requiredOption("--since <date>", "first observation date (YYYY-MM-DD)")
		.option("--until <date>", "last observation date (YYYY-MM-DD)")
		.action(async (o: { since: string; until?: string }) => {
			const since = isoDate(o.since);
			const until = o.until === undefined ? undefined : isoDate(o.until);
			ensureLayout(home);
			const now = () => DateTime.utc();
			const connectors = (deps.connectors ?? defaultConnectors)(
				loadScript(defaultScenario(home)),
				new EnvSecretProvider(),
				now,
			);
			const store = new SqliteSeriesStore(seriesDb(home));
			const results: { connector: string; added?: number; error?: string }[] =
				[];
			try {
				for (const c of connectors) {
					try {
						results.push({
							connector: c.id,
							added: await runConnector(c, store, since, until, now()),
						});
					} catch (e) {
						results.push({
							connector: c.id,
							...(e instanceof PartialFetchError && e.added !== undefined
								? { added: e.added }
								: {}),
							error: e instanceof Error ? e.message : String(e),
						});
					}
				}
			} finally {
				store.close();
			}
			out(json(results));
			const failed = results.filter((r) => r.error !== undefined);
			if (failed.length > 0) {
				throw new Error(
					`series fetch failed for: ${failed.map((r) => `${r.connector} (${r.error})`).join("; ")}`,
				);
			}
		});
	series
		.command("query")
		.description("print observations known as of a time")
		.argument("<id>", "series id")
		.option("--start <date>", "first observation date")
		.option("--end <date>", "last observation date")
		.option("--as-of <iso>", "UTC time, default now")
		.action(
			(id: string, o: { start?: string; end?: string; asOf?: string }) => {
				if (!existsSync(seriesDb(home))) {
					throw new Error(
						`no series store at ${seriesDb(home)}; run init and series fetch`,
					);
				}
				const asOf = o.asOf === undefined ? isoUtc(DateTime.utc()) : o.asOf;
				const store = new SqliteSeriesStore(seriesDb(home), { readonly: true });
				try {
					out(json(store.query([id], asOf, o.start, o.end)[id] ?? []));
				} finally {
					store.close();
				}
			},
		);

	/** Runs every default event connector over [since, until]; mirrors `series fetch`. */
	async function fetchEvents(
		label: string,
		kind: "news" | "calendar",
		since: string,
		until: string | undefined,
	): Promise<void> {
		ensureLayout(home);
		const now = () => DateTime.utc();
		const connectors = (deps.eventConnectors ?? defaultEventConnectors)(
			scriptSymbols(loadScript(defaultScenario(home))),
			new EnvSecretProvider(),
			now,
		).filter((c) => c.kind === kind);
		const store = new EventStore(seriesDb(home));
		const results: { connector: string; added?: number; error?: string }[] = [];
		try {
			for (const c of connectors) {
				try {
					const r = await runEventConnector(c, store, since, until, now());
					results.push({ connector: c.id, added: r[kind] });
				} catch (e) {
					results.push({
						connector: c.id,
						...(e instanceof PartialFetchError && e.added !== undefined
							? { added: e.added }
							: {}),
						error: e instanceof Error ? e.message : String(e),
					});
				}
			}
		} finally {
			store.close();
		}
		out(json(results));
		const failed = results.filter((r) => r.error !== undefined);
		if (failed.length > 0) {
			throw new Error(
				`${label} failed for: ${failed.map((r) => `${r.connector} (${r.error})`).join("; ")}`,
			);
		}
	}

	program
		.command("news")
		.description("news from the default sources")
		.command("fetch")
		.description("fetch news into the series store")
		.requiredOption("--since <date>", "first publish date (YYYY-MM-DD)")
		.option("--until <date>", "last publish date (YYYY-MM-DD)")
		.action(async (o: { since: string; until?: string }) => {
			await fetchEvents(
				"news fetch",
				"news",
				isoDate(o.since),
				o.until === undefined ? undefined : isoDate(o.until),
			);
		});

	program
		.command("calendar")
		.description("earnings calendar")
		.command("fetch")
		.description("fetch upcoming earnings dates, starting today (US Eastern)")
		.option("--days <n>", "days ahead", "30")
		.action(async (o: { days: string }) => {
			const days = Number(o.days);
			if (!/^\d+$/.test(o.days) || days < 1 || days > 90) {
				throw new Error(
					`--days must be an integer from 1 to 90, got ${o.days}`,
				);
			}
			const since = etDate(DateTime.utc());
			await fetchEvents(
				"calendar fetch",
				"calendar",
				since,
				addDays(since, days),
			);
		});

	const mock = program.command("mock").description("mock SnapTrade brokerage");
	mock
		.command("init")
		.description("copy a scenario script into HOUSEVIEW_HOME/mock")
		.addOption(
			new Option("--scenario <name>", "scenario")
				.choices(["baseline", "split_2024"])
				.default("baseline"),
		)
		.option("--force", "overwrite an existing scenario.yaml")
		.action((o: { scenario: ScenarioName; force?: boolean }) => {
			const dest = mockScenario(home);
			if (existsSync(dest) && !o.force) {
				throw new Error(`${dest} already exists (use --force to overwrite)`);
			}
			mkdirSync(dirname(dest), { recursive: true });
			copyFileSync(scenarioPath(o.scenario), dest);
			out(dest);
		});
	mock
		.command("sync")
		.description("generate, sync into the ledger, then reconcile")
		.option("--at <iso>", "simulated now (UTC), default now")
		.action(async (o: { at?: string }) => {
			const file = mockScenario(home);
			if (!existsSync(file)) {
				throw new Error(`no scenario at ${file}; run: houseview mock init`);
			}
			const now = o.at === undefined ? DateTime.utc() : utc(o.at);
			const script = loadScript(file);
			const store = new SqliteSeriesStore(seriesDb(home));
			try {
				const prices = new SeriesPriceSource(store, isoUtc(now), script);
				requireLatestCloses(script, prices, now);
				const state = generate(script, prices, stateDate(now));
				const ledger = new Ledger(home);
				const sync = await syncBrokerage(
					new MockSnapTradeClient(state, prices, () => now),
					ledger,
					now,
				);
				const reconcile = runDailyReconcile(ledger, now, prices);
				out(json({ sync, reconcile }));
			} finally {
				store.close();
			}
		});

	const snapshot = program.command("snapshot").description("frozen snapshots");
	snapshot
		.command("export")
		.description("export a frozen scenario snapshot")
		.requiredOption("--as-of <iso>", "UTC time the snapshot is frozen at")
		.requiredOption("--out <dir>", "output directory (must be empty or new)")
		.option(
			"--scenario <path>",
			"scenario yaml, default: $HOUSEVIEW_HOME/mock/scenario.yaml if present, else built-in baseline",
		)
		.action(async (o: { asOf: string; out: string; scenario?: string }) => {
			const m = await exportSnapshot(
				o.scenario ?? defaultScenario(home),
				home,
				o.asOf,
				o.out,
			);
			out(json(m));
		});

	await program.parseAsync(argv, { from: "user" });
}

const isEntry =
	process.argv[1] !== undefined &&
	fileURLToPath(import.meta.url) === process.argv[1];

if (isEntry) {
	run(process.argv.slice(2)).catch((e: unknown) => {
		if (e instanceof CommanderError) {
			process.exitCode = e.exitCode;
		} else {
			process.stderr.write(
				`error: ${e instanceof Error ? e.message : String(e)}\n`,
			);
			process.exitCode = 1;
		}
	});
}
