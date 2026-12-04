import { spawn } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	AlreadyRunning,
	addDays,
	DaemonNotRunning,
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
	RpcError,
	rpc,
	runConnector,
	runDailyReconcile,
	runEventConnector,
	type ScenarioName,
	type ScenarioScript,
	SeriesPriceSource,
	SqliteSeriesStore,
	scenarioPath,
	scriptSymbols,
	startDaemon,
	stateDate,
	syncBrokerage,
	toolCallTimeoutMs,
} from "@houseview/core";
import {
	TOKEN_TTL_MAX_SEC,
	TOKEN_TTL_MIN_SEC,
	zIsoDate,
} from "@houseview/protocol";
import { Command, CommanderError, Option } from "commander";
import { DateTime } from "luxon";
import { parse as parseYaml } from "yaml";
import { registerEval } from "./eval.js";
import { installService, realRunner, uninstallService } from "./service.js";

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
		.option("--symbols <list>", "extra stock/ETF symbols, comma separated")
		.option("--fred <list>", "extra FRED series ids, comma separated")
		.action(
			async (o: {
				since: string;
				until?: string;
				symbols?: string;
				fred?: string;
			}) => {
				const since = isoDate(o.since);
				const until = o.until === undefined ? undefined : isoDate(o.until);
				const list = (v: string | undefined, re: RegExp, flag: string) => {
					if (v === undefined) return undefined;
					const items = v.split(",").map((x) => x.trim());
					for (const x of items) {
						if (!re.test(x)) throw new Error(`invalid ${flag} value: ${x}`);
					}
					return items;
				};
				const symbols = list(o.symbols, /^[A-Z][A-Z0-9.]{0,9}$/, "--symbols");
				const fred = list(o.fred, /^[A-Z0-9_]{1,40}$/, "--fred");
				ensureLayout(home);
				const now = () => DateTime.utc();
				const connectors = (deps.connectors ?? defaultConnectors)(
					loadScript(defaultScenario(home)),
					new EnvSecretProvider(),
					now,
					{ ...(symbols ? { symbols } : {}), ...(fred ? { fred } : {}) },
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
			},
		);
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

	const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const logPath = join(home, "logs", "houseviewd.log");
	const fail = (e: unknown): never => {
		if (e instanceof RpcError) {
			process.stderr.write(`error ${e.code}: ${e.message}\n`);
			process.exit(1);
		}
		throw e;
	};

	/** RPC-stops the daemon and waits for its process and socket to go away. */
	const stopDaemon = async (): Promise<void> => {
		let pid: number | undefined;
		const r = (await rpc(home, "daemon.stop")) as { pid?: unknown };
		if (typeof r.pid === "number" && r.pid > 0) pid = r.pid;
		const alive = (p: number): boolean => {
			try {
				process.kill(p, 0);
				return true;
			} catch (e) {
				// EPERM: the process exists but belongs to someone else.
				return (e as NodeJS.ErrnoException).code === "EPERM";
			}
		};
		// Wait for the process itself to exit, not just its socket, so an
		// immediate `daemon start` never meets the old lock holder.
		const deadline = Date.now() + 10_000;
		const sock = join(home, "run", "houseviewd.sock");
		while (existsSync(sock) || (pid !== undefined && alive(pid))) {
			if (Date.now() > deadline)
				throw new Error("daemon did not stop within 10s");
			await sleep(100);
		}
	};

	const daemon = program.command("daemon").description("houseviewd");
	daemon
		.command("run")
		.description("run the daemon in the foreground")
		.action(async () => {
			ensureLayout(home);
			let d: Awaited<ReturnType<typeof startDaemon>>;
			try {
				d = await startDaemon({ home });
			} catch (e) {
				if (e instanceof AlreadyRunning) {
					process.stderr.write(`already running (pid ${e.pid})\n`);
					process.exit(1);
				}
				throw e;
			}
			const stop = () => void d.close().catch(() => undefined);
			process.on("SIGINT", stop);
			process.on("SIGTERM", stop);
			await d.closed;
			process.exit(0);
		});
	daemon
		.command("start")
		.description("start the daemon in the background")
		.action(async () => {
			ensureLayout(home);
			try {
				const st = (await rpc(home, "daemon.status")) as { pid: number };
				out(`already running (pid ${st.pid})`);
				return;
			} catch (e) {
				if (!(e instanceof DaemonNotRunning)) throw e;
			}
			const log = openSync(logPath, "a");
			const child = spawn(
				process.execPath,
				[...process.execArgv, fileURLToPath(import.meta.url), "daemon", "run"],
				{
					detached: true,
					stdio: ["ignore", log, log],
					env: { ...process.env, ...env } as NodeJS.ProcessEnv,
				},
			);
			let exited: number | null | undefined;
			child.on("exit", (c) => {
				exited = c;
			});
			child.unref();
			const deadline = Date.now() + 10_000;
			while (Date.now() < deadline) {
				try {
					const st = (await rpc(home, "daemon.status")) as { pid: number };
					out(String(st.pid));
					return;
				} catch (e) {
					if (!(e instanceof DaemonNotRunning)) throw e;
				}
				if (exited !== undefined) {
					const tail = readFileSync(logPath, "utf8")
						.split("\n")
						.slice(-20)
						.join("\n");
					throw new Error(`daemon exited early (code ${exited}):\n${tail}`);
				}
				await sleep(100);
			}
			throw new Error(`daemon did not become ready within 10s; see ${logPath}`);
		});
	daemon
		.command("stop")
		.description("stop the daemon")
		.action(async () => {
			try {
				await stopDaemon();
			} catch (e) {
				fail(e);
			}
			out("stopped");
		});
	const serviceOpts = (o: { force?: boolean; dryRun?: boolean }) => ({
		platform: process.platform,
		userHome: env.HOME ?? userInfo().homedir,
		hvHome: resolve(home),
		node: process.execPath,
		// tsx's CLI is resolved by installService only (uninstall works without it).
		repo: resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."),
		user: userInfo().username,
		uid: userInfo().uid,
		envPath: env.PATH ?? process.env.PATH,
		run: realRunner,
		...o,
	});
	daemon
		.command("install")
		.description("install houseviewd as a systemd user unit / launchd agent")
		.option("--force", "overwrite a service pointing at another HOUSEVIEW_HOME")
		.option("--dry-run", "print the files and commands only")
		.action(async (o: { force?: boolean; dryRun?: boolean }) => {
			for (const l of await installService({
				...serviceOpts(o),
				stopUnmanaged: async () => {
					try {
						await stopDaemon();
						return true;
					} catch (e) {
						if (e instanceof DaemonNotRunning) return false;
						throw e;
					}
				},
			}))
				out(l);
		});
	daemon
		.command("uninstall")
		.description("remove the systemd user unit / launchd agent")
		.option("--dry-run", "print the commands only")
		.action(async (o: { dryRun?: boolean }) => {
			for (const l of await uninstallService(serviceOpts(o))) out(l);
		});
	daemon
		.command("status")
		.description("print daemon status")
		.action(async () => {
			try {
				out(json(await rpc(home, "daemon.status")));
			} catch (e) {
				if (e instanceof DaemonNotRunning) {
					process.stderr.write(`${e.message}\n`);
					process.exit(1);
				}
				fail(e);
			}
		});

	program
		.command("tool")
		.description("call daemon tools")
		.command("call")
		.argument("<name>", "tool name")
		.option("--args <json>", "tool arguments as JSON", "{}")
		.option("--token <t>", "scoped token")
		.action(async (name: string, o: { args: string; token?: string }) => {
			let args: unknown;
			try {
				args = JSON.parse(o.args);
			} catch {
				throw new Error("--args is not valid JSON");
			}
			try {
				const r = (await rpc(
					home,
					"tools.call",
					{
						name,
						arguments: args,
						...(o.token === undefined ? {} : { token: o.token }),
					},
					{ timeoutMs: toolCallTimeoutMs(name) },
				)) as { result: unknown };
				out(json(r.result));
			} catch (e) {
				fail(e);
			}
		});

	/** Reads a rule file: YAML whose top level is the rule object itself. */
	const readRule = (file: string): Record<string, unknown> => {
		let doc: unknown;
		try {
			doc = parseYaml(readFileSync(file, "utf8"));
		} catch (e) {
			throw new Error(
				`cannot read rule ${file}: ${e instanceof Error ? e.message : String(e)}`,
			);
		}
		if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
			throw new Error(`rule ${file} must be a YAML mapping (the rule itself)`);
		}
		return doc as Record<string, unknown>;
	};
	const callBacktest = async (
		name: string,
		args: Record<string, unknown>,
		token: string | undefined,
	): Promise<void> => {
		try {
			const r = (await rpc(
				home,
				"tools.call",
				{
					name,
					arguments: args,
					...(token === undefined ? {} : { token }),
				},
				{ timeoutMs: toolCallTimeoutMs(name) },
			)) as { result: unknown };
			out(json(r.result));
		} catch (e) {
			if (e instanceof DaemonNotRunning) {
				process.stderr.write(`${e.message}\n`);
				process.exit(1);
			}
			fail(e);
		}
	};
	const backtest = program
		.command("backtest")
		.description("backtest a rule through the running daemon");
	backtest
		.command("run")
		.description(
			"run a backtest; the file is the rule itself (not wrapped in a `rule:` key)",
		)
		.requiredOption("--rule <file>", "rule YAML file")
		.option("--token <t>", "scoped token")
		.action(async (o: { rule: string; token?: string }) => {
			await callBacktest("backtest_run", { rule: readRule(o.rule) }, o.token);
		});
	backtest
		.command("sweep")
		.description(
			"sweep a parameter grid with a train/test split; the file is the rule itself",
		)
		.requiredOption("--rule <file>", "rule YAML file")
		.requiredOption("--grid <json>", 'parameter grid, e.g. {"n":[20,50]}')
		.requiredOption("--train-end <date>", "last training date (YYYY-MM-DD)")
		.option("--token <t>", "scoped token")
		.action(
			async (o: {
				rule: string;
				grid: string;
				trainEnd: string;
				token?: string;
			}) => {
				const rule = readRule(o.rule);
				let grid: unknown;
				try {
					grid = JSON.parse(o.grid);
				} catch {
					throw new Error("--grid is not valid JSON");
				}
				let trainEnd: string;
				try {
					trainEnd = isoDate(o.trainEnd);
				} catch {
					throw new Error("--train-end must be YYYY-MM-DD");
				}
				await callBacktest(
					"backtest_sweep",
					{ rule, grid, split: { train_end: trainEnd } },
					o.token,
				);
			},
		);

	program
		.command("token")
		.description("scoped tokens")
		.command("issue")
		.requiredOption("--scopes <list>", "comma-separated scopes")
		.option("--ttl <sec>", "lifetime in seconds", "600")
		.option("--parent <token>", "parent token")
		.action(async (o: { scopes: string; ttl: string; parent?: string }) => {
			const ttl = Number(o.ttl);
			if (
				!/^\d+$/.test(o.ttl) ||
				ttl < TOKEN_TTL_MIN_SEC ||
				ttl > TOKEN_TTL_MAX_SEC
			)
				throw new Error(
					`--ttl must be an integer from ${TOKEN_TTL_MIN_SEC} to ${TOKEN_TTL_MAX_SEC}, got ${o.ttl}`,
				);
			try {
				const r = (await rpc(home, "token.issue", {
					scopes: o.scopes
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean),
					ttl_sec: ttl,
					...(o.parent === undefined ? {} : { parent_token: o.parent }),
				})) as { token: string };
				out(r.token);
			} catch (e) {
				fail(e);
			}
		});

	registerEval(program, home, out, env);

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
