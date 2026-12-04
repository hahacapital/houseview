import { z } from "zod";
import { zBacktestRule } from "./backtest.js";
import { zHarnessName } from "./runs.js";

/**
 * The YAML files under <home>/config, the only source of configuration
 * (plan 6 part B). A missing file means every default below.
 */

/** A lowercase id: schedule, rule or connector. */
export const zSlug = z
	.string()
	.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "只能用小写字母、数字、- 和 _，最长 64");

/** Five-field cron; core checks it with croner when proposing. */
export const zCron = z
	.string()
	.trim()
	.min(9)
	.max(100)
	.refine((s) => s.split(/\s+/).length === 5, "cron 要写 5 段：分 时 日 月 周");

function isZone(tz: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: tz });
		return true;
	} catch {
		return false;
	}
}

/** An IANA time zone such as Asia/Shanghai. */
export const zTimeZone = z
	.string()
	.min(1)
	.max(64)
	.refine(isZone, "不是有效的 IANA 时区");

const zHhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "时间写成 HH:MM");

const zSymbol = z
	.string()
	.min(1)
	.max(32)
	.regex(/^[A-Za-z0-9.^:=_-]+$/);

// ---- schedules.yaml ----

export const zScheduleArgs = z.strictObject({
	focus: z.array(z.string().min(1).max(100)).max(20).optional(),
	workflow: z.literal("event_impact").optional(),
	prompt_note: z.string().max(500).optional(),
});

export const zSchedule = z.strictObject({
	id: zSlug,
	kind: z.enum(["brief", "workflow"]),
	cron: zCron,
	catchup_minutes: z.int().min(0).max(720).default(120),
	enabled: z.boolean().default(true),
	args: zScheduleArgs.default({}),
});
export type Schedule = z.infer<typeof zSchedule>;

export const zSchedulesFile = z.strictObject({
	version: z.literal(1).default(1),
	/** Defaults to the machine's time zone (the preview says which). */
	timezone: zTimeZone.optional(),
	items: z.array(zSchedule).max(100).default([]),
});
export type SchedulesFile = z.infer<typeof zSchedulesFile>;

// ---- rules.yaml ----

/** A deterministic alert (S24); asset, signal and params are checked like zBacktestRule. */
export const zAlertRule = z.strictObject({
	id: zSlug,
	asset: zBacktestRule.shape.asset,
	signal: zBacktestRule.shape.signal,
	params: zBacktestRule.shape.params,
	notify: z.enum(["flip", "on_true"]).default("flip"),
	note: z.string().max(200).optional(),
	enabled: z.boolean().default(true),
});
export type AlertRule = z.infer<typeof zAlertRule>;

export const zRulesFile = z.strictObject({
	version: z.literal(1).default(1),
	items: z.array(zAlertRule).max(200).default([]),
});
export type RulesFile = z.infer<typeof zRulesFile>;

// ---- push.yaml ----

const zVaultName = z
	.string()
	.min(1)
	.max(64)
	.regex(/^[A-Za-z0-9_.-]+$/);

export const zTelegramChannel = z.strictObject({
	/** Vault entry holding the bot token; the token itself never appears here. */
	vault_entry: zVaultName,
	/** Set by the /start binding (plan 6 D2); null until bound. */
	chat_id: z
		.string()
		.regex(/^-?\d{1,20}$/)
		.nullable()
		.default(null),
});

export const zQuietHours = z.strictObject({ start: zHhmm, end: zHhmm });

export const zEventAlerts = z.strictObject({
	enabled: z.boolean().default(false),
	move_pct: z.number().positive().max(100).default(5),
	symbols: z.array(zSymbol).max(100).optional(),
});

export const zPushFile = z.strictObject({
	version: z.literal(1).default(1),
	channels: z
		.strictObject({ telegram: zTelegramChannel.optional() })
		.default({}),
	quiet_hours: zQuietHours.optional(),
	event_alerts: zEventAlerts.default({ enabled: false, move_pct: 5 }),
});
export type PushFile = z.infer<typeof zPushFile>;

// ---- limits.yaml ----

const zUsd = z.number().positive().max(10_000);

/** Limit fields without defaults, so a partial `set` never resets the rest. */
const LIMIT_FIELDS = {
	per_run_usd: zUsd,
	monthly_usd: zUsd,
	wall_clock_min: z.int().min(1).max(240),
	codex_tokens_per_run: z.int().min(1000).max(100_000_000),
	daily_wakeups: z.int().min(0).max(1000),
	daily_pushes: z.int().min(0).max(1000),
	auth: z.enum(["subscription", "api_key"]),
	env_secrets: z.boolean(),
	/** Harness of unattended runs whose job does not name one. */
	harness: zHarnessName,
	/** Model of those runs; omitted, the harness's default (codex: the price table's). */
	model: z.string().min(1).max(100),
};

export const LIMIT_DEFAULTS = {
	per_run_usd: 1,
	monthly_usd: 30,
	wall_clock_min: 15,
	codex_tokens_per_run: 400_000,
	daily_wakeups: 10,
	daily_pushes: 20,
	auth: "subscription",
	env_secrets: true,
	harness: "claude",
} as const;

export const zLimitsFile = z.strictObject({
	version: z.literal(1).default(1),
	per_run_usd: LIMIT_FIELDS.per_run_usd.default(LIMIT_DEFAULTS.per_run_usd),
	monthly_usd: LIMIT_FIELDS.monthly_usd.default(LIMIT_DEFAULTS.monthly_usd),
	wall_clock_min: LIMIT_FIELDS.wall_clock_min.default(
		LIMIT_DEFAULTS.wall_clock_min,
	),
	codex_tokens_per_run: LIMIT_FIELDS.codex_tokens_per_run.default(
		LIMIT_DEFAULTS.codex_tokens_per_run,
	),
	daily_wakeups: LIMIT_FIELDS.daily_wakeups.default(
		LIMIT_DEFAULTS.daily_wakeups,
	),
	daily_pushes: LIMIT_FIELDS.daily_pushes.default(LIMIT_DEFAULTS.daily_pushes),
	auth: LIMIT_FIELDS.auth.default(LIMIT_DEFAULTS.auth),
	env_secrets: LIMIT_FIELDS.env_secrets.default(LIMIT_DEFAULTS.env_secrets),
	harness: LIMIT_FIELDS.harness.default(LIMIT_DEFAULTS.harness),
	model: LIMIT_FIELDS.model.optional(),
});
export type LimitsFile = z.infer<typeof zLimitsFile>;

// ---- sources.yaml ----

export const zAgentConnector = z.strictObject({
	id: zSlug,
	code_sha256: z.string().regex(/^[0-9a-f]{64}$/),
	schedule_cron: zCron,
	enabled: z.boolean().default(true),
});
export type AgentConnector = z.infer<typeof zAgentConnector>;

const zFredId = z
	.string()
	.min(1)
	.max(40)
	.regex(/^[A-Z0-9_]+$/);

export const zSourcesFile = z.strictObject({
	version: z.literal(1).default(1),
	mock_scenario: zSlug.optional(),
	extra_symbols: z.array(zSymbol).max(200).optional(),
	fred: z.array(zFredId).max(200).optional(),
	agent_connectors: z.array(zAgentConnector).max(50).default([]),
});
export type SourcesFile = z.infer<typeof zSourcesFile>;

/** Every config file, by its name under <home>/config (`<name>.yaml`). */
export const CONFIG_FILE_SCHEMAS = {
	schedules: zSchedulesFile,
	rules: zRulesFile,
	push: zPushFile,
	limits: zLimitsFile,
	sources: zSourcesFile,
} as const;
export type ConfigFileName = keyof typeof CONFIG_FILE_SCHEMAS;
export const CONFIG_FILE_NAMES = Object.keys(
	CONFIG_FILE_SCHEMAS,
) as ConfigFileName[];

export interface ConfigSnapshot {
	schedules: SchedulesFile;
	rules: RulesFile;
	push: PushFile;
	limits: LimitsFile;
	sources: SourcesFile;
}

// ---- config_propose changes (plan 6 〔我定〕20) ----

const upsert = <T extends string, I extends z.ZodType>(target: T, item: I) =>
	z.strictObject({
		target: z.literal(target),
		op: z.literal("upsert"),
		item,
	});
const remove = <T extends string>(target: T) =>
	z.strictObject({
		target: z.literal(target),
		op: z.literal("remove"),
		id: zSlug,
	});

/**
 * `set` values: given keys replace the current ones; nested objects merge
 * key by key; null removes an optional key (or resets it to its default).
 */
export const zPushSet = z.strictObject({
	channels: z
		.strictObject({
			telegram: z
				.strictObject({
					vault_entry: zVaultName.optional(),
					chat_id: z
						.string()
						.regex(/^-?\d{1,20}$/)
						.nullable()
						.optional(),
				})
				.nullable()
				.optional(),
		})
		.optional(),
	quiet_hours: zQuietHours.nullable().optional(),
	event_alerts: z
		.strictObject({
			enabled: z.boolean().optional(),
			move_pct: z.number().positive().max(100).optional(),
			symbols: z.array(zSymbol).max(100).nullable().optional(),
		})
		.optional(),
});

/** `model: null` removes the model (back to the harness default); `harness: null` resets to claude. */
export const zLimitsSet = z
	.strictObject({
		...LIMIT_FIELDS,
		harness: LIMIT_FIELDS.harness.nullable(),
		model: LIMIT_FIELDS.model.nullable(),
	})
	.partial();

export const zSourcesSet = z.strictObject({
	mock_scenario: zSlug.nullable().optional(),
	extra_symbols: z.array(zSymbol).max(200).nullable().optional(),
	fred: z.array(zFredId).max(200).nullable().optional(),
});

export const zConfigChange = z.union([
	upsert("schedules", zSchedule),
	remove("schedules"),
	upsert("rules", zAlertRule),
	remove("rules"),
	upsert("sources.agent_connectors", zAgentConnector),
	remove("sources.agent_connectors"),
	z.strictObject({
		target: z.literal("push"),
		op: z.literal("set"),
		values: zPushSet,
	}),
	z.strictObject({
		target: z.literal("limits"),
		op: z.literal("set"),
		values: zLimitsSet,
	}),
	z.strictObject({
		target: z.literal("sources"),
		op: z.literal("set"),
		values: zSourcesSet,
	}),
	z.strictObject({
		target: z.enum(["vault_grant", "vault_revoke"]),
		entry: zVaultName,
		connector: z.string().min(1).max(80),
	}),
	z.strictObject({
		target: z.literal("connector_install"),
		connector_id: zSlug,
		staging_sha256: z.string().regex(/^[0-9a-f]{64}$/),
		schedule_cron: zCron,
	}),
]);
export type ConfigChange = z.infer<typeof zConfigChange>;
export type ConfigTarget = ConfigChange["target"];

// ---- preview ----

export const zNextRun = z.object({
	id: z.string(),
	/** Local wall-clock time in the schedule's zone, "YYYY-MM-DD HH:MM". */
	local: z.string(),
	zone: z.string(),
	utc: z.string(),
	describe: z.string(),
});

export const zProposalPreview = z.object({
	/** Chinese text to relay to the user as is. */
	summary: z.string(),
	/** Unified diff of the YAML before and after (≤200 lines). */
	diff: z.string(),
	next_runs: z.array(zNextRun),
	cost: z.object({
		/** This change's own monthly estimate. */
		monthly_usd: z.string(),
		/** Every scheduled run after the change. */
		total_monthly_usd: z.string(),
		basis: z.enum(["history", "default"]),
		label: z.literal("估算"),
	}),
	uses_quota: z.boolean(),
	loosens: z.array(z.string()),
	test: z.object({
		status: z.enum(["ok", "failed", "skipped"]),
		detail: z.string(),
	}),
	warnings: z.array(z.string()),
});
export type ProposalPreview = z.infer<typeof zProposalPreview>;
