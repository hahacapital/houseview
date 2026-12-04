import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentConnector,
	agentCaller,
	altSeriesId,
	CONNECTOR_TEST_TIMEOUT_SEC,
	type ConfigChange,
	type ConnectorSpec,
	type IsoDate,
	type Observation,
	type SeriesMeta,
	zSlug,
} from "@houseview/protocol";
import type { ChangeRecord } from "../config/changes.js";
import { scheduleZone } from "../config/cost.js";
import { unifiedDiff } from "../config/preview.js";
import { applyFileChange, type ExternalChange } from "../config/propose.js";
import { describeCron, nextFires } from "../config/schedule.js";
import type {
	ConfigService,
	NextRun,
	TargetPreview,
	TesterResult,
} from "../config/service.js";
import type { ChangeMeta } from "../config/store.js";
import { sha256 } from "../config/store.js";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import type { PushMessage } from "../push/channel.js";
import type { SeriesStore } from "../store/series.js";
import { type Clock, etDate, isoUtc } from "../time.js";
import { ToolArgError, ToolFailed } from "../tools/context.js";
import type { VaultService } from "../vault/service.js";
import {
	type Bundle,
	BundleError,
	bundleSha256,
	connectorDir,
	currentDir,
	readBundle,
	removeTree,
	stagingDir,
	writeReadOnly,
	writeStaging,
} from "./bundle.js";
import {
	type PythonRuntime,
	resolvePythonRuntime,
	SandboxUnavailable,
	sandboxAvailability,
} from "./bwrap.js";
import {
	runSandboxed,
	type SandboxResult,
	type SandboxRunOptions,
	secretRedactor,
} from "./connector.js";
import { normalizeRows } from "./observations.js";

/** Runs a connector in the sandbox; the default resolves the uv interpreter once. */
export type SandboxRunner = (
	o: Omit<SandboxRunOptions, "python">,
) => Promise<SandboxResult>;

/** Wall clock for a scheduled run (a backfill may take longer than a test). */
export const CONNECTOR_JOB_TIMEOUT_SEC = 300;
/** A run waiting for the vault to be unlocked tries again this much later. */
export const LOCKED_RETRY_MIN = 30;
const SAMPLE_ROWS = 10;
const STDERR_TAIL_CHARS = 2000;

/** D2's PushService.enqueue, as far as this module needs it. */
export interface PushSink {
	enqueue(
		m: PushMessage,
		key: string,
		o?: { countsTowardCap?: boolean },
	): unknown;
}

export interface AgentConnectorsOptions {
	home: string;
	clock: Clock;
	series: SeriesStore;
	/** Registers the connector_install target and testers when given. */
	config?: ConfigService;
	vault?: VaultService;
	/** Where tamper alerts go (looked up when needed: push starts after this module). */
	push?: () => PushSink | undefined;
	/** Test seam (default: bubblewrap via runSandboxed). */
	run?: SandboxRunner;
	testTimeoutSec?: number;
	jobTimeoutSec?: number;
	/** Test seam: more fields for the connector's stdin (e.g. a test CA). */
	extraInput?: Record<string, unknown>;
}

export interface SeriesSummary {
	id: string;
	first_obs: IsoDate | null;
	last_obs: IsoDate | null;
	count: number;
}

export interface SampleRow {
	series_id: string;
	obs_date: IsoDate;
	value: number | null;
	available_at: string;
	vintage: string;
}

/** What connector_test returns. */
export interface ConnectorTestResult {
	ok: boolean;
	/** ran; unavailable (no sandbox on this machine); not_run (e.g. a missing grant). */
	sandbox: "ran" | "unavailable" | "not_run";
	rows: number;
	per_series: SeriesSummary[];
	sample: SampleRow[];
	domains_used: string[];
	domains_denied: string[];
	stderr_tail: string;
	errors: string[];
}

/** staging/<sha>/test.json */
interface StoredTest extends ConnectorTestResult {
	at: string;
	sha256: string;
	since: IsoDate | null;
	until: IsoDate;
}

/** IN_PROCESS_JOBS' JobResult (plan 6 E1). */
export interface ConnectorJobResult {
	status: "succeeded" | "failed" | "retry_at";
	at?: string;
	detail?: string;
}

const FREQ: Record<
	ConnectorSpec["series"][number]["freq"],
	SeriesMeta["freq"]
> = { daily: "D", weekly: "W", monthly: "M", quarterly: "Q" };
const FREQ_LABEL: Record<ConnectorSpec["series"][number]["freq"], string> = {
	daily: "每天",
	weekly: "每周",
	monthly: "每月",
	quarterly: "每季",
};

type Secrets =
	| { ok: true; secrets: Record<string, string> }
	| { ok: false; error: string; locked?: boolean };

type Ran =
	| {
			kind: "ran";
			result: SandboxResult;
			used: string[];
			denied: string[];
	  }
	| { kind: "unavailable"; reason: string }
	| { kind: "error"; message: string };

function defaultRunner(): SandboxRunner {
	let python: PythonRuntime | undefined;
	return async (o) => {
		const a = sandboxAvailability();
		if (!a.ok) throw new SandboxUnavailable(a.reason);
		python ??= resolvePythonRuntime();
		return runSandboxed({ ...o, python });
	};
}

function emptyResult(
	sandbox: ConnectorTestResult["sandbox"],
	errors: string[],
): ConnectorTestResult {
	return {
		ok: false,
		sandbox,
		rows: 0,
		per_series: [],
		sample: [],
		domains_used: [],
		domains_denied: [],
		stderr_tail: "",
		errors,
	};
}

/**
 * Agent-written connectors (plan 6 I2): staging (connector_propose), sandboxed
 * test runs (connector_test), installs through config confirmation
 * (connector_install) and scheduled runs (job sync.agent_connector).
 * A daemon module (DaemonServices.connectors).
 */
export class AgentConnectors implements DaemonModule {
	private readonly run: SandboxRunner;
	private unsubscribe: (() => void) | undefined;

	constructor(private readonly o: AgentConnectorsOptions) {
		this.run = o.run ?? defaultRunner();
	}

	/** The daemon's factory (DEFAULT_MODULES.connectors). */
	static fromServices(svc: DaemonServices): AgentConnectors {
		return new AgentConnectors({
			home: svc.runtime.home,
			clock: svc.runtime.clock,
			series: svc.ctx.series,
			config: svc.config,
			vault: svc.vault,
			push: () => {
				const p = svc.push as Partial<PushSink> | undefined;
				return typeof p?.enqueue === "function" ? (p as PushSink) : undefined;
			},
		});
	}

	/** Hooks into the config service (install target, testers, reloads), then reconciles. */
	start(): void {
		const cfg = this.o.config;
		if (cfg) {
			cfg.registerTarget("connector_install", {
				preview: (c, svc) => this.installPreview(c, svc),
				apply: (c, meta, svc) => this.installApply(c, meta, svc),
			});
			cfg.registerTester("connector_install", (c) =>
				Promise.resolve(this.installTester(c)),
			);
			cfg.registerTester("sources.agent_connectors", (c) =>
				Promise.resolve(this.sourcesTester(c)),
			);
			this.unsubscribe = cfg.store.onReload((_c, file) => {
				if (file === "sources") this.reconcile();
			});
		}
		this.reconcile();
	}

	close(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}

	// ---- connector_propose ----

	propose(spec: ConnectorSpec, code: string) {
		const ids = spec.series.map((s) => s.id);
		const dup = ids.find((id, i) => ids.indexOf(id) !== i);
		if (dup !== undefined)
			throw new ToolArgError(`series 里的 id ${dup} 重复了`);
		const owner = agentCaller(spec.id);
		for (const id of ids) {
			const full = altSeriesId(spec.id, id);
			const m = this.o.series.getMeta(full);
			if (m !== null && m.source !== owner)
				throw new ToolArgError(
					`序列 ${full} 已被 ${m.source} 使用，换一个 series id`,
				);
		}
		const w = writeStaging(this.o.home, spec, code);
		return {
			connector_id: spec.id,
			staging_sha256: w.sha256,
			created: w.created,
			series_ids: ids.map((id) => altSeriesId(spec.id, id)),
			next: '调 connector_test 在沙箱里试跑；通过后用 config_propose {target: "connector_install"} 提议安装，用户确认后才会定时运行和入库',
		};
	}

	// ---- connector_test ----

	async test(
		id: string,
		sha: string,
		since?: IsoDate,
	): Promise<ConnectorTestResult> {
		const b = this.staged(id, sha);
		const now = this.o.clock();
		const fetchedAt = isoUtc(now);
		const today = etDate(now);
		const from = since ?? b.spec.history_start ?? null;
		const sec = this.secretsFor(b.spec);
		if (!sec.ok) return emptyResult("not_run", [sec.error]);
		const ran = await this.runBundle(
			b,
			sec.secrets,
			from,
			today,
			this.o.testTimeoutSec ?? CONNECTOR_TEST_TIMEOUT_SEC,
		);
		if (ran.kind === "unavailable")
			return emptyResult("unavailable", [`沙箱不可用：${ran.reason}`]);
		if (ran.kind === "error") return emptyResult("not_run", [ran.message]);
		const r = ran.result;
		const norm = normalizeRows(r.rows, b.spec, fetchedAt, today);
		const errors = [
			...exitErrors(r),
			...r.errors,
			...norm.errors,
			...(r.rows.length === 0 && r.errors.length === 0
				? ["没有输出任何数据行"]
				: []),
		];
		const result: ConnectorTestResult = {
			ok:
				r.exitCode === 0 &&
				!r.killed &&
				errors.length === 0 &&
				norm.observations.length > 0,
			sandbox: "ran",
			rows: norm.observations.length,
			per_series: summarize(b.spec, norm.observations),
			sample: norm.observations.slice(0, SAMPLE_ROWS).map((x) => ({
				series_id: x.seriesId,
				obs_date: x.obsDate,
				value: x.value,
				available_at: x.availableAt,
				vintage: x.vintage,
			})),
			domains_used: ran.used,
			domains_denied: ran.denied,
			stderr_tail: r.stderr.slice(-STDERR_TAIL_CHARS),
			errors,
		};
		const stored: StoredTest = {
			at: fetchedAt,
			sha256: sha,
			since: from,
			until: today,
			...result,
		};
		writeFileSync(
			join(stagingDir(this.o.home, id, sha), "test.json"),
			`${JSON.stringify(stored, null, 2)}\n`,
		);
		return result;
	}

	// ---- install (config_propose target connector_install) ----

	private installChange(c: ExternalChange) {
		if (c.target !== "connector_install")
			throw new Error(`not a connector install: ${c.target}`);
		return c;
	}

	private passedTest(id: string, sha: string): StoredTest {
		const t = this.readTest(id, sha);
		if (t === null || !t.ok)
			throw new ToolArgError(
				"这个版本还没在沙箱里试跑通过：先调 connector_test，ok 为 true 后再提议安装",
			);
		return t;
	}

	private installItem(
		c: Extract<ConfigChange, { target: "connector_install" }>,
	): AgentConnector {
		return {
			id: c.connector_id,
			code_sha256: c.staging_sha256,
			schedule_cron: c.schedule_cron,
			enabled: true,
		};
	}

	private installPreview(
		change: ExternalChange,
		svc: ConfigService,
	): TargetPreview {
		const c = this.installChange(change);
		const id = c.connector_id;
		const b = this.staged(id, c.staging_sha256, true);
		const t = this.passedTest(id, c.staging_sha256);
		const cfg = svc.config();
		const a = applyFileChange(cfg, {
			target: "sources.agent_connectors",
			op: "upsert",
			item: this.installItem(c),
		});
		const path = svc.store.path("sources");
		const oldText = existsSync(path) ? readFileSync(path, "utf8") : "";
		const newText = svc.store.render("sources", a.value);
		const existing = cfg.sources.agent_connectors.find((x) => x.id === id);
		const verb =
			existing === undefined
				? "安装"
				: existing.code_sha256 !== c.staging_sha256
					? "升级"
					: "修改";
		const { lines: secretLines, warnings } = this.grantStatus(b.spec);
		const describe = describeCron(c.schedule_cron);
		// The zone the scheduler runs conn:<id> in.
		const zone = scheduleZone(cfg, svc.localZone);
		const next_runs: NextRun[] = nextFires(
			c.schedule_cron,
			zone,
			svc.now(),
			3,
		).map((d) => ({
			id,
			local: d.toFormat("yyyy-MM-dd HH:mm"),
			zone,
			utc: isoUtc(d),
			describe,
		}));
		const head = [
			`连接器 ${id}（${b.spec.name}）：${b.spec.description}`,
			`代码版本 ${c.staging_sha256.slice(0, 12)}（main.py ${b.code.split("\n").length} 行，只用 Python 标准库，在沙箱里运行）`,
			`访问的域名（只能 HTTPS 443，含子域）：${b.spec.domains.join("、")}`,
			"序列：",
			...b.spec.series.map(
				(s) =>
					`  ${altSeriesId(id, s.id)}：${s.name}，${s.unit}，${FREQ_LABEL[s.freq]}，发布延迟 ${s.release_lag_days} 天（没给 available_at 时按 obs_date + ${s.release_lag_days} 天的美东 0 点算，且不晚于抓取时刻）；来源和许可：${s.license_note}`,
			),
			`试跑（${t.at}，since ${t.since ?? "不限"}）：${t.rows} 行`,
			...t.per_series.map(
				(s) =>
					`  ${s.id}：${s.first_obs ?? "-"} ~ ${s.last_obs ?? "-"}，${s.count} 条`,
			),
			"样本：",
			...t.sample
				.slice(0, 5)
				.map(
					(s) =>
						`  ${s.series_id} ${s.obs_date} = ${s.value}（available_at ${s.available_at}）`,
				),
			`Vault 条目：${secretLines}`,
			"",
		].join("\n");
		const diff = unifiedDiff(oldText, newText, {
			from: "sources.yaml（现在）",
			to: "sources.yaml（改后）",
		});
		return {
			action: `${verb} agent 写的连接器 ${id}（${b.spec.name}）`,
			diff: `${head}${diff}`,
			base_hashes: { sources: svc.store.hash("sources") },
			after_hashes: { sources: sha256(newText) },
			loosens: [
				`运行 agent 写的代码：连接器 ${id} 按 ${describe} 在沙箱里运行，可访问 ${b.spec.domains.join("、")}`,
			],
			warnings,
			next_runs,
			uses_quota: false,
		};
	}

	private installApply(
		change: ExternalChange,
		meta: ChangeMeta,
		svc: ConfigService,
	): ChangeRecord {
		const c = this.installChange(change);
		const id = c.connector_id;
		const b = this.staged(id, c.staging_sha256, true);
		this.passedTest(id, c.staging_sha256);
		const a = applyFileChange(svc.config(), {
			target: "sources.agent_connectors",
			op: "upsert",
			item: this.installItem(c),
		});
		// Code first: a crash before sources.yaml is written leaves a version
		// that reconcile() puts back in line with sources.yaml at the next start.
		writeReadOnly(currentDir(this.o.home, id), b);
		this.upsertSeriesMeta(b);
		appendFileSync(
			join(connectorDir(this.o.home, id), "installs.jsonl"),
			`${JSON.stringify({
				at: isoUtc(this.o.clock()),
				sha256: b.sha256,
				...(meta.proposal_id !== undefined && {
					proposal_id: meta.proposal_id,
				}),
			})}\n`,
		);
		return svc.store.write("sources", a.value, meta);
	}

	private installTester(change: ConfigChange): TesterResult {
		if (change.target !== "connector_install") return { ok: true, detail: "" };
		const t = this.readTest(change.connector_id, change.staging_sha256);
		if (t === null || !t.ok)
			return { ok: false, detail: "这个版本没有通过 connector_test" };
		return {
			ok: true,
			detail: `${t.at} 在沙箱里试跑通过，${t.rows} 行，访问了 ${t.domains_used.join("、") || "（无记录）"}`,
		};
	}

	/** A direct upsert can change the schedule, never bring in unconfirmed code. */
	private sourcesTester(change: ConfigChange): TesterResult {
		if (change.target !== "sources.agent_connectors")
			return { ok: true, detail: "" };
		if (change.op === "remove")
			return {
				ok: true,
				detail: `生效后连接器 ${change.id} 的代码会被移除，已入库的数据保留`,
			};
		const item = change.item;
		if (this.installs(item.id).has(item.code_sha256))
			return { ok: true, detail: "代码是确认安装过的版本" };
		return {
			ok: false,
			detail:
				"这个代码版本没有经过 connector_install 确认安装，改了也不会运行；新代码要走 connector_propose → connector_test → connector_install",
		};
	}

	// ---- reconcile installed code with sources.yaml ----

	/**
	 * Make each current/ match sources.yaml: remove the code of connectors no
	 * longer listed (an undone install, a removal) and put back the version
	 * listed when it is another one confirmed before (an undone upgrade). A
	 * version never confirmed is never installed here, and a current/ that is
	 * no intact bundle is left alone for the job to refuse and report.
	 */
	reconcile(): void {
		const cfg = this.o.config?.config();
		if (cfg === undefined) return;
		const root = join(this.o.home, "series", "connectors");
		if (!existsSync(root)) return;
		for (const id of readdirSync(root)) {
			if (!zSlug.safeParse(id).success) continue;
			const cur = currentDir(this.o.home, id);
			const entry = cfg.sources.agent_connectors.find((x) => x.id === id);
			try {
				if (entry === undefined) {
					if (existsSync(cur)) removeTree(cur);
					continue;
				}
				const have = installedSha(cur);
				if (have === entry.code_sha256) continue;
				if (have === "broken") continue;
				if (!this.installs(id).has(entry.code_sha256)) continue;
				const b = readBundle(
					stagingDir(this.o.home, id, entry.code_sha256),
					entry.code_sha256,
				);
				writeReadOnly(cur, b);
				this.upsertSeriesMeta(b);
			} catch {
				// leave it: the job refuses whatever does not match
			}
		}
	}

	// ---- scheduled runs (job sync.agent_connector) ----

	/**
	 * Whether the installed code of `id` names vault entries, so its scheduled
	 * run waits while the vault is locked (like JOBS_NEEDING_SECRETS). Code
	 * that cannot be read counts as not: the job then runs and reports it.
	 */
	needsSecrets(id: string): boolean {
		const entry = this.o.config
			?.config()
			.sources.agent_connectors.find((x) => x.id === id);
		if (entry === undefined) return false;
		try {
			const b = readBundle(currentDir(this.o.home, id), entry.code_sha256, {
				exact: true,
			});
			return (b.spec.secrets ?? []).length > 0;
		} catch {
			return false;
		}
	}

	async runInstalled(id: string): Promise<ConnectorJobResult> {
		const entry = this.o.config
			?.config()
			.sources.agent_connectors.find((x) => x.id === id);
		if (entry === undefined)
			return { status: "failed", detail: `连接器 ${id} 没有安装` };
		if (!entry.enabled)
			return { status: "succeeded", detail: `连接器 ${id} 已停用，跳过` };
		const cur = currentDir(this.o.home, id);
		if (!existsSync(cur))
			return {
				status: "failed",
				detail: `连接器 ${id} 没有安装：sources.yaml 里有它，但没有确认安装过的代码`,
			};
		let b: Bundle;
		try {
			b = readBundle(cur, entry.code_sha256, { exact: true });
		} catch (e) {
			const why = e instanceof BundleError ? e.message : "读不出来";
			const detail = `连接器 ${id} 的代码和确认安装的不一致（${why}），已拒绝运行`;
			this.alert(id, entry.code_sha256, detail, cur);
			return { status: "failed", detail };
		}
		const now = this.o.clock();
		const fetchedAt = isoUtc(now);
		const today = etDate(now);
		const sec = this.secretsFor(b.spec);
		if (!sec.ok)
			return sec.locked
				? {
						status: "retry_at",
						at: isoUtc(now.plus({ minutes: LOCKED_RETRY_MIN })),
						detail: sec.error,
					}
				: { status: "failed", detail: sec.error };
		const since = this.resumeFrom(b.spec, fetchedAt);
		const ran = await this.runBundle(
			b,
			sec.secrets,
			since,
			today,
			this.o.jobTimeoutSec ?? CONNECTOR_JOB_TIMEOUT_SEC,
		);
		if (ran.kind === "unavailable")
			return { status: "failed", detail: `沙箱不可用：${ran.reason}` };
		if (ran.kind === "error") return { status: "failed", detail: ran.message };
		const r = ran.result;
		const failed = [...exitErrors(r), ...(r.killed ? r.errors : [])];
		let inserted = 0;
		let norm = { observations: [] as Observation[], errors: [] as string[] };
		if (failed.length === 0) {
			norm = normalizeRows(r.rows, b.spec, fetchedAt, today);
			this.upsertSeriesMeta(b);
			inserted = this.o.series.addObservations(norm.observations);
		}
		const errors = [
			...failed,
			...r.errors.filter((e) => !failed.includes(e)),
			...norm.errors,
		];
		this.logRun(id, {
			at: fetchedAt,
			sha256: b.sha256,
			status: failed.length === 0 ? "succeeded" : "failed",
			rows: r.rows.length,
			inserted,
			errors,
			domains_used: ran.used,
			domains_denied: ran.denied,
		});
		if (failed.length > 0)
			return {
				status: "failed",
				detail: `连接器 ${id} 运行失败，没有入库：${errors.slice(0, 3).join("；")}`,
			};
		const notes =
			errors.length > 0 ? `；拒收：${errors.slice(0, 3).join("；")}` : "";
		return {
			status: "succeeded",
			detail: `连接器 ${id}：新增 ${inserted} 行（输出 ${r.rows.length} 行）${notes}`,
		};
	}

	// ---- helpers ----

	/** The staged bundle, verified. Missing → invalid_args; altered → failed. */
	private staged(id: string, sha: string, argError = false): Bundle {
		const dir = stagingDir(this.o.home, id, sha);
		if (!existsSync(dir))
			throw new ToolArgError(
				`没有连接器 ${id} 的暂存版本 ${sha.slice(0, 12)}：先调 connector_propose`,
			);
		try {
			const b = readBundle(dir, sha);
			if (b.spec.id !== id) throw new BundleError("spec.id 和目录不一致");
			return b;
		} catch (e) {
			const why = e instanceof BundleError ? e.message : "读不出来";
			const msg = `暂存的代码被改过（${why}），请重新 connector_propose`;
			throw argError ? new ToolArgError(msg) : new ToolFailed(msg);
		}
	}

	private readTest(id: string, sha: string): StoredTest | null {
		try {
			const t = JSON.parse(
				readFileSync(
					join(stagingDir(this.o.home, id, sha), "test.json"),
					"utf8",
				),
			) as StoredTest;
			return t.sha256 === sha ? t : null;
		} catch {
			return null;
		}
	}

	/** Versions of `id` confirmed by the user at some point. */
	private installs(id: string): Set<string> {
		const p = join(connectorDir(this.o.home, id), "installs.jsonl");
		if (!existsSync(p)) return new Set();
		const out = new Set<string>();
		for (const line of readFileSync(p, "utf8").split("\n")) {
			try {
				const sha = (JSON.parse(line) as { sha256?: unknown }).sha256;
				if (typeof sha === "string") out.add(sha);
			} catch {
				// a torn last line
			}
		}
		return out;
	}

	/**
	 * Vault entries the spec names, if each is granted to agent:<id>. Only the
	 * vault is asked: unlike built-in connectors there is no fallback to
	 * environment variables, so nothing personal reaches agent-written code.
	 */
	private secretsFor(spec: ConnectorSpec): Secrets {
		const names = spec.secrets ?? [];
		if (names.length === 0) return { ok: true, secrets: {} };
		const caller = agentCaller(spec.id);
		const v = this.o.vault;
		if (v === undefined || !existsSync(v.path))
			return {
				ok: false,
				error: `连接器要用 Vault 条目 ${names.join("、")}，但还没有 Vault：先 houseview vault init 并存入条目，再用 config_propose {target: "vault_grant"} 授权给 ${caller}`,
			};
		if (v.locked)
			return {
				ok: false,
				locked: true,
				error: "Vault 锁着，请先在终端执行 `houseview unlock`",
			};
		const store = v.store();
		const secrets: Record<string, string> = {};
		for (const name of names) {
			if (!store.has(name))
				return {
					ok: false,
					error: `Vault 里没有条目 ${name}：先用 vault_input_link 让用户存进去，再用 config_propose {target: "vault_grant", entry: "${name}", connector: "${caller}"} 提议授权`,
				};
			if (!store.meta(name).connectors.includes(caller))
				return {
					ok: false,
					error: `Vault 条目 ${name} 还没授权给 ${caller}：用 config_propose {target: "vault_grant", entry: "${name}", connector: "${caller}"} 提议授权，用户确认后再试`,
				};
			secrets[name] = v.secrets.get(name, caller);
		}
		return { ok: true, secrets };
	}

	private grantStatus(spec: ConnectorSpec): {
		lines: string;
		warnings: string[];
	} {
		const names = spec.secrets ?? [];
		if (names.length === 0) return { lines: "不需要", warnings: [] };
		const caller = agentCaller(spec.id);
		const v = this.o.vault;
		if (v === undefined || !existsSync(v.path) || v.locked)
			return {
				lines: names.join("、"),
				warnings: [
					`Vault 没有打开，没法检查 ${names.join("、")} 是否已授权给 ${caller}；安装不会授权，缺的授权要另外用 vault_grant 提议`,
				],
			};
		const store = v.store();
		const missing = names.filter(
			(n) => !store.has(n) || !store.meta(n).connectors.includes(caller),
		);
		return {
			lines: names
				.map((n) => `${n}（${missing.includes(n) ? "未授权" : "已授权"}）`)
				.join("、"),
			warnings: missing.map(
				(n) =>
					`连接器要用 Vault 条目 ${n}，还没授权给 ${caller}；安装不会授权，需要另外用 config_propose {target: "vault_grant", entry: "${n}", connector: "${caller}"} 提议`,
			),
		};
	}

	/** Copy the verified bytes to a private directory and run them there. */
	private async runBundle(
		b: Bundle,
		secrets: Record<string, string>,
		since: IsoDate | null,
		until: IsoDate,
		timeoutSec: number,
	): Promise<Ran> {
		const dir = mkdtempSync(join(tmpdir(), "hv-conn-"));
		const used = new Set<string>();
		const denied = new Set<string>();
		const v = this.o.vault;
		const redact = v ? (s: string) => v.redactor.redact(s) : undefined;
		const builtIn = secretRedactor(secrets);
		try {
			writeFileSync(join(dir, "main.py"), b.code);
			writeFileSync(join(dir, "spec.json"), b.specText);
			const result = await this.run({
				codeDir: dir,
				input: {
					...this.o.extraInput,
					secrets,
					since,
					until,
					series: b.spec.series.map((s) => s.id),
				},
				allow: b.spec.domains,
				timeoutSec,
				log: (e) => {
					const h = e.host.slice(0, 120);
					(e.allowed ? used : denied).add(redact ? redact(h) : h);
				},
				...(redact && { redact }),
			});
			// The sandbox redacts too; this also covers any runner passed in.
			const red = (s: string) => {
				const x = builtIn(s);
				return redact ? redact(x) : x;
			};
			return {
				kind: "ran",
				result: {
					...result,
					rows: result.rows.map((r) => redactDeep(r, red)),
					stderr: red(result.stderr),
					errors: result.errors.map(red),
				},
				used: [...used],
				denied: [...denied],
			};
		} catch (e) {
			if (e instanceof SandboxUnavailable)
				return { kind: "unavailable", reason: e.reason };
			return {
				kind: "error",
				message: `沙箱运行失败（${e instanceof Error ? e.name : "unknown"}）`,
			};
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	/** Earliest last-stored obs_date over the spec's series; history_start when one is empty. */
	private resumeFrom(spec: ConnectorSpec, asOf: string): IsoDate | null {
		const ids = spec.series.map((s) => altSeriesId(spec.id, s.id));
		const got = this.o.series.query(ids, asOf);
		let from: IsoDate | null = null;
		for (const id of ids) {
			const last = got[id]?.at(-1)?.obsDate;
			if (last === undefined) return spec.history_start ?? null;
			if (from === null || last < from) from = last;
		}
		return from;
	}

	private upsertSeriesMeta(b: Bundle): void {
		for (const s of b.spec.series)
			this.o.series.upsertSeries({
				id: altSeriesId(b.spec.id, s.id),
				name: s.name,
				source: agentCaller(b.spec.id),
				unit: s.unit,
				freq: FREQ[s.freq],
				releaseLag: `P${s.release_lag_days}D`,
				connectorHash: b.sha256,
				license: s.license_note,
			});
	}

	private alert(id: string, sha: string, detail: string, dir: string): void {
		try {
			this.o.push?.()?.enqueue(
				{
					kind: "system",
					title: "连接器已拒绝运行",
					body: `${detail}。目录：${dir}。如果不是你改的，可能有程序动过它；要恢复请重新走 connector_propose → connector_test → 确认安装。`,
				},
				`connector_tamper:${id}:${sha.slice(0, 16)}`,
			);
		} catch {
			// the job's own failure detail still says it
		}
	}

	private logRun(id: string, rec: Record<string, unknown>): void {
		try {
			const dir = connectorDir(this.o.home, id);
			mkdirSync(dir, { recursive: true });
			appendFileSync(join(dir, "runs.jsonl"), `${JSON.stringify(rec)}\n`);
		} catch {
			// a log line is not worth failing the run
		}
	}
}

/** The hash an intact install in `dir` has, null when absent, "broken" otherwise. */
function installedSha(dir: string): string | null | "broken" {
	if (!existsSync(dir)) return null;
	try {
		const code = readFileSync(join(dir, "main.py"), "utf8");
		const text = readFileSync(join(dir, "spec.json"), "utf8");
		const sha = bundleSha256(text, code);
		readBundle(dir, sha, { exact: true });
		return sha;
	} catch {
		return "broken";
	}
}

function redactDeep(v: unknown, red: (s: string) => string): unknown {
	if (typeof v === "string") return red(v);
	if (Array.isArray(v)) return v.map((x) => redactDeep(x, red));
	if (typeof v === "object" && v !== null)
		return Object.fromEntries(
			Object.entries(v).map(([k, x]) => [red(k), redactDeep(x, red)]),
		);
	return v;
}

function exitErrors(r: SandboxResult): string[] {
	if (r.killed || r.exitCode === 0) return [];
	return [`main.py 退出码 ${r.exitCode ?? "无"}`];
}

function summarize(spec: ConnectorSpec, obs: Observation[]): SeriesSummary[] {
	return spec.series.map((s) => {
		const id = altSeriesId(spec.id, s.id);
		const dates = obs
			.filter((o) => o.seriesId === id)
			.map((o) => o.obsDate)
			.sort();
		return {
			id,
			first_obs: dates[0] ?? null,
			last_obs: dates.at(-1) ?? null,
			count: dates.length,
		};
	});
}

/** Job kind of a scheduled agent-connector run (IN_PROCESS_JOBS key, plan 6 E1). */
export const AGENT_CONNECTOR_JOB = "sync.agent_connector";

/**
 * The connector a sync.agent_connector job runs: `args.connector_id` (as the
 * scheduler's conn:<id> tasks and jobs.run write it) or `connector_id`.
 */
export function connectorIdOf(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const p = payload as { connector_id?: unknown; args?: unknown };
	const args =
		typeof p.args === "object" && p.args !== null
			? (p.args as { connector_id?: unknown })
			: {};
	const id = args.connector_id ?? p.connector_id;
	return zSlug.safeParse(id).success ? (id as string) : undefined;
}

/** IN_PROCESS_JOBS handler for sync.agent_connector (payload: see connectorIdOf). */
export async function agentConnectorJob(
	svc: DaemonServices,
	job: { kind?: string; payload: unknown },
): Promise<ConnectorJobResult> {
	const id = connectorIdOf(job.payload);
	if (id === undefined)
		return { status: "failed", detail: "job 参数不对：需要 connector_id" };
	const c = svc.connectors;
	if (c === undefined)
		return { status: "failed", detail: "连接器服务没有启用" };
	return c.runInstalled(id);
}
