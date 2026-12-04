import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type {
	ConfigChange,
	ConfigSnapshot,
	ConfigTarget,
	ProposalPreview,
} from "@houseview/protocol";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import {
	DataEngineError,
	DataEngineUnavailable,
} from "../dataengine/supervisor.js";
import type { StateStore } from "../state/store.js";
import { type Clock, isoUtc } from "../time.js";
import {
	ToolArgError,
	type ToolCaller,
	type ToolContext,
} from "../tools/context.js";
import {
	type ApplyResult,
	applyConfirmed,
	applyProposal,
	CLIENTS_WITHOUT_TOOL_CONFIRM,
	type ConfirmGateway,
	cancelProposal,
	history,
	recoveryNote,
	show,
	type UndoResult,
	undoChange,
} from "./apply.js";
import type { ChangeRecord, ChangeSource } from "./changes.js";
import {
	monthlyEstimate,
	perRunCost,
	scheduleCostKind,
	scheduleZone,
	usd,
} from "./cost.js";
import { summaryText, unifiedDiff } from "./preview.js";
import {
	applyFileChange,
	type ExternalChange,
	isFileChange,
	loosening,
	runnerNotes,
	usesQuota,
} from "./propose.js";
import { describeCron, nextFires } from "./schedule.js";
import { type ChangeMeta, ConfigStore, isConfigFile, sha256 } from "./store.js";

export type { PendingConfirmation } from "./apply.js";
export {
	type ApplyResult,
	CLIENTS_WITHOUT_TOOL_CONFIRM,
	type ConfirmGateway,
	type UndoResult,
};

/** How often the daemon looks for hand edits (plan 6 B1: every minute). */
export const MANUAL_EDIT_CHECK_MS = 60_000;
/** Proposals expire after this long (plan 6 〔我定〕8). */
export const PROPOSAL_TTL_MIN = 30;
/** Testers get this long, so config_propose answers inside the 10 s rpc timeout. */
export const TESTER_BUDGET_MS = 7_000;

export type NextRun = ProposalPreview["next_runs"][number];

/** A tester's verdict; it never blocks the proposal. */
export interface TesterResult {
	ok: boolean;
	detail: string;
}

/**
 * Tries a change before it is proposed (a push channel's test message, a rule's
 * current value). Registered per target: B registers "rules", D2 "push".
 */
export type ConfigTester = (
	change: ConfigChange,
	after: ConfigSnapshot,
	svc: ConfigService,
) => Promise<TesterResult>;

/** What a non-file target (vault_grant, vault_revoke, connector_install) shows. */
export interface TargetPreview {
	/** Chinese one-liner, e.g. "授权连接器 agent:gpu 使用 Vault 条目 vast_key". */
	action: string;
	diff: string;
	/** {resource: hash} now; config_apply refuses if any changed. */
	base_hashes: Record<string, string>;
	/** {resource: hash} expected after apply (interrupted-apply recovery). */
	after_hashes?: Record<string, string>;
	loosens: string[];
	warnings?: string[];
	next_runs?: NextRun[];
	uses_quota?: boolean;
}

/**
 * A config_propose target carried out by another part (C5 vault grants, I2
 * connector installs). `apply` does the change and records it, through
 * svc.store.write for config files or svc.store.recordExternal otherwise.
 */
export interface TargetHandler {
	preview(
		change: ExternalChange,
		svc: ConfigService,
	): TargetPreview | Promise<TargetPreview>;
	apply(
		change: ExternalChange,
		meta: ChangeMeta,
		svc: ConfigService,
	): ChangeRecord;
}

/**
 * Something other than a config file that changes go through (e.g. "vault").
 * Its hash backs the stale-proposal and undo checks; `undo` reverses a record
 * whose `file` is this resource and records the reversal with `meta`.
 */
export interface ConfigResource {
	hash(): string;
	undo(rec: ChangeRecord, meta: ChangeMeta, svc: ConfigService): ChangeRecord;
}

export interface ConfigServiceOptions {
	home: string;
	clock: Clock;
	state: StateStore;
	/** Tool context, for testers that need the DataEngine. */
	ctx?: ToolContext;
	/** Zone for schedules.yaml without its own (default: this machine's). */
	localZone?: string;
	/** Hand-edit check interval (default MANUAL_EDIT_CHECK_MS). */
	checkMs?: number;
	/** Test seam, passed to ConfigStore. */
	hooks?: ConstructorParameters<typeof ConfigStore>[2];
	/** Default CLIENTS_WITHOUT_TOOL_CONFIRM. */
	clientsWithoutToolConfirm?: readonly string[];
}

export interface ProposeResult {
	proposal_id: string;
	expires_at: string;
	preview: ProposalPreview;
}

/** Stored with a proposal beside the preview the agent sees. */
interface StoredPreview extends ProposalPreview {
	action: string;
	after_hashes: Record<string, string>;
}

function machineZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function newId(prefix: string): string {
	return `${prefix}_${randomBytes(6).toString("hex")}`;
}

/**
 * Conversational configuration (plan 6 part B): the config files, proposals,
 * apply/undo and the change log. A daemon module (DaemonServices.config).
 */
export class ConfigService implements DaemonModule {
	readonly store: ConfigStore;
	readonly localZone: string;
	/** How long testers may take inside config_propose. */
	testerBudgetMs = TESTER_BUDGET_MS;
	protected readonly o: ConfigServiceOptions;
	protected readonly testers = new Map<string, ConfigTester>();
	protected readonly targets = new Map<string, TargetHandler>();
	protected readonly resources = new Map<string, ConfigResource>();
	/** Clients whose config_apply/config_undo go through the confirm gateway. */
	readonly clientsWithoutToolConfirm: readonly string[];
	private gateway: ConfirmGateway | undefined;
	private timer: NodeJS.Timeout | undefined;

	constructor(o: ConfigServiceOptions) {
		this.o = o;
		this.localZone = o.localZone ?? machineZone();
		this.clientsWithoutToolConfirm =
			o.clientsWithoutToolConfirm ?? CLIENTS_WITHOUT_TOOL_CONFIRM;
		this.store = new ConfigStore(o.home, o.clock, o.hooks);
		const ctx = o.ctx;
		if (ctx !== undefined)
			this.registerTester("rules", (c) => testRule(ctx, c, o.clock));
	}

	/** The daemon's factory (DEFAULT_MODULES.config). */
	static fromServices(svc: DaemonServices): ConfigService {
		return new ConfigService({
			home: svc.runtime.home,
			clock: svc.runtime.clock,
			state: svc.state,
			ctx: svc.ctx,
		});
	}

	get state(): StateStore {
		return this.o.state;
	}

	now() {
		return this.o.clock();
	}

	/** The last valid configuration. */
	config(): ConfigSnapshot {
		return this.store.current();
	}

	// ---- extension points ----

	/** Try changes to `target` while proposing (one tester per target). */
	registerTester(target: ConfigTarget, fn: ConfigTester): void {
		this.testers.set(target, fn);
	}

	/** Carry out a non-file target (vault_grant, vault_revoke, connector_install). */
	registerTarget(target: ExternalChange["target"], h: TargetHandler): void {
		this.targets.set(target, h);
	}

	/** A non-file resource that change records name in `file`. */
	registerResource(name: string, r: ConfigResource): void {
		this.resources.set(name, r);
	}

	/** Confirmation outside the harness (D2 sets the Telegram one). */
	setConfirmGateway(g: ConfirmGateway | undefined): void {
		this.gateway = g;
	}

	get confirmGateway(): ConfirmGateway | undefined {
		return this.gateway;
	}

	targetHandler(target: string): TargetHandler | undefined {
		return this.targets.get(target);
	}

	resource(name: string): ConfigResource | undefined {
		return this.resources.get(name);
	}

	/** Current hash of a config file or registered resource. */
	hashOf(resource: string): string {
		if (isConfigFile(resource)) return this.store.hash(resource);
		const r = this.resources.get(resource);
		if (r === undefined) throw new Error(`unknown config resource ${resource}`);
		return r.hash();
	}

	// ---- lifecycle ----

	/** Look for hand edits now (also run at start and every minute). */
	checkManualEdits(): void {
		this.store.load((file, hash) => recoveryNote(this, file, hash));
	}

	start(): void {
		this.checkManualEdits();
		this.timer = setInterval(() => {
			try {
				this.checkManualEdits();
			} catch {
				/* retried next minute */
			}
		}, this.o.checkMs ?? MANUAL_EDIT_CHECK_MS);
		this.timer.unref();
	}

	close(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	// ---- config_propose ----

	async propose(
		change: ConfigChange,
		caller: ToolCaller,
	): Promise<ProposeResult> {
		const before = this.config();
		const now = this.now();
		let action: string;
		let diff: string;
		let base_hashes: Record<string, string>;
		let after_hashes: Record<string, string> = {};
		let after = before;
		let loosens: string[];
		const warnings: string[] = [];
		let next_runs: NextRun[] = [];
		let uses_quota: boolean;
		let zoneNote: string | undefined;
		if (isFileChange(change)) {
			const a = applyFileChange(before, change);
			after = { ...before, [a.file]: a.value };
			const path = this.store.path(a.file);
			const oldText = existsSync(path) ? readFileSync(path, "utf8") : "";
			const newText = this.store.render(a.file, a.value);
			action = a.action;
			diff = unifiedDiff(oldText, newText, {
				from: `${a.file}.yaml（现在）`,
				to: `${a.file}.yaml（改后）`,
			});
			base_hashes = { [a.file]: this.store.hash(a.file) };
			after_hashes = { [a.file]: sha256(newText) };
			loosens = loosening(before, after);
			warnings.push(...runnerNotes(before, after));
			uses_quota = usesQuota(before, after, change);
			const broken = this.store.errors().find((e) => e.file === a.file);
			if (broken)
				warnings.push(
					`${a.file}.yaml 手改后校验不过（${broken.message}），确认后会被这次的结果覆盖`,
				);
			if (change.target === "schedules" && change.op === "upsert") {
				const s = change.item;
				const tz = scheduleZone(after, this.localZone);
				if (after.schedules.timezone === undefined) zoneNote = `本机时区 ${tz}`;
				if (s.enabled) next_runs = this.nextRuns(s.id, s.cron, tz, 3);
			} else if (
				change.target === "sources.agent_connectors" &&
				change.op === "upsert"
			)
				next_runs = this.nextRuns(
					change.item.id,
					change.item.schedule_cron,
					scheduleZone(after, this.localZone),
					3,
				);
		} else {
			const h = this.targets.get(change.target);
			if (h === undefined)
				throw new ToolArgError(
					`${change.target} 这类改动还没接上（由计划 6 的 ${change.target === "connector_install" ? "I2" : "C5"} 部分实现）`,
				);
			const t = await h.preview(change, this);
			action = t.action;
			diff = t.diff;
			base_hashes = t.base_hashes;
			after_hashes = t.after_hashes ?? {};
			loosens = t.loosens;
			warnings.push(...(t.warnings ?? []));
			next_runs = t.next_runs ?? [];
			uses_quota = t.uses_quota ?? false;
		}

		// Cost: this change's own part, and every run after the change.
		const total = monthlyEstimate(after, this.state, now, this.localZone);
		const beforeTotal = monthlyEstimate(
			before,
			this.state,
			now,
			this.localZone,
		);
		let own = total.usd.minus(beforeTotal.usd);
		let basis = total.basis;
		let perRunNote: string | undefined;
		if (change.target === "schedules" && change.op === "upsert") {
			const part = total.parts.get(change.item.id);
			if (part) {
				own = part.usd;
				basis = part.perRun.basis;
				perRunNote = `每次约 $${usd(part.perRun.usd)}，每月约 ${part.runs.toFixed(1)} 次`;
			}
		}
		if (own.isNegative()) own = own.times(0);
		if (total.usd.greaterThan(after.limits.monthly_usd))
			warnings.push(
				`改完后每月估算 $${usd(total.usd)} 超过每月上限 $${after.limits.monthly_usd}，到上限后当月的后台运行会被跳过`,
			);
		if (change.target === "schedules" && change.op === "upsert") {
			const per = perRunCost(this.state, scheduleCostKind(change.item));
			if (per.usd.greaterThan(after.limits.per_run_usd))
				warnings.push(
					`单次估算 $${usd(per.usd)} 超过单次上限 $${after.limits.per_run_usd}，运行可能在中途被停下`,
				);
		}

		const test = await this.runTester(change, after);
		const preview: Omit<ProposalPreview, "summary"> = {
			diff,
			next_runs,
			cost: {
				monthly_usd: usd(own),
				total_monthly_usd: usd(total.usd),
				basis,
				label: "估算",
			},
			uses_quota,
			loosens,
			test,
			warnings,
		};
		const full: ProposalPreview = {
			summary: summaryText(preview, {
				action,
				zoneNote,
				perRunNote,
				ttlMin: PROPOSAL_TTL_MIN,
			}),
			...preview,
		};
		const id = newId("proposal");
		const expires_at = isoUtc(this.now().plus({ minutes: PROPOSAL_TTL_MIN }));
		const stored: StoredPreview = { ...full, action, after_hashes };
		this.state.proposalPut({
			id,
			change,
			preview: stored,
			baseHashes: base_hashes,
			client: caller.client ?? null,
			expiresAt: expires_at,
		});
		return { proposal_id: id, expires_at, preview: full };
	}

	// ---- apply, undo, history, show (B3) ----

	/** config_apply. */
	apply(proposalId: string, caller: ToolCaller): Promise<ApplyResult> {
		return applyProposal(this, proposalId, caller);
	}

	/** A confirmation from outside the harness (D2's Telegram 确认 button). */
	applyConfirmed(
		proposalId: string,
		source: Extract<ChangeSource, "telegram_confirm">,
	): ApplyResult | UndoResult {
		return applyConfirmed(this, proposalId, source);
	}

	/** D2's 取消 button; false when the proposal was not pending. */
	cancel(proposalId: string): boolean {
		return cancelProposal(this, proposalId);
	}

	/** config_undo. */
	undo(changeId: string | undefined, caller: ToolCaller): Promise<UndoResult> {
		return undoChange(this, changeId, caller);
	}

	/** config_history. */
	history(o: { limit?: number; file?: string }) {
		return history(this, o);
	}

	/** config_show. */
	show(o: { targets?: (keyof ConfigSnapshot)[] }) {
		return show(this, o);
	}

	protected nextRuns(
		id: string,
		cron: string,
		tz: string,
		n: number,
	): NextRun[] {
		return nextFires(cron, tz, this.now(), n).map((d) => ({
			id,
			local: d.toFormat("yyyy-MM-dd HH:mm"),
			zone: tz,
			utc: isoUtc(d),
			describe: describeCron(cron),
		}));
	}

	private async runTester(
		change: ConfigChange,
		after: ConfigSnapshot,
	): Promise<ProposalPreview["test"]> {
		const fn = this.testers.get(change.target);
		if (fn === undefined)
			return { status: "skipped", detail: "这类改动不需要试连" };
		let timer: NodeJS.Timeout | undefined;
		const late = new Promise<TesterResult>((resolve) => {
			timer = setTimeout(
				() =>
					resolve({
						ok: false,
						detail: `${Math.round(this.testerBudgetMs / 1000)} 秒内没算完，先生成提议；生效后会在下次运行时检查`,
					}),
				this.testerBudgetMs,
			);
		});
		try {
			const r = await Promise.race([
				Promise.resolve().then(() => fn(change, after, this)),
				late,
			]);
			return { status: r.ok ? "ok" : "failed", detail: r.detail.slice(0, 500) };
		} catch (e) {
			return { status: "failed", detail: testerErrorText(e) };
		} finally {
			clearTimeout(timer);
		}
	}
}

function testerErrorText(e: unknown): string {
	if (e instanceof DataEngineUnavailable)
		return `DataEngine 不可用：${e.reason}`;
	if (e instanceof DataEngineError)
		return `DataEngine 报错：${e.message.slice(0, 300)}`;
	if (e instanceof Error) return `${e.name}: ${e.message.slice(0, 300)}`;
	return "试连失败";
}

/** B's tester: the rule's value on the latest trading day, via signals_eval. */
async function testRule(
	ctx: ToolContext,
	change: ConfigChange,
	clock: Clock,
): Promise<TesterResult> {
	if (change.target !== "rules" || change.op !== "upsert")
		return { ok: true, detail: "删除规则不需要试算" };
	const r = (await ctx.dataengine.call("signals_eval", {
		asset: change.item.asset,
		signal: change.item.signal,
		params: change.item.params,
		as_of: isoUtc(clock()),
	})) as { date?: string; value?: boolean };
	return {
		ok: true,
		detail: `按现有数据，${r.date ?? "?"} 收盘后规则${r.value ? "成立" : "不成立"}`,
	};
}
