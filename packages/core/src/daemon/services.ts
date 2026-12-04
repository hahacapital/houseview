import { ConfigService } from "../config/service.js";
import { Coordinator } from "../orchestrator/coordinator.js";
import { PushService } from "../push/service.js";
import { Runner } from "../runner/runner.js";
import { AgentConnectors } from "../sandbox/agent.js";
import { Scheduler } from "../scheduler/scheduler.js";
import type { SelfCheckResult } from "../selfcheck.js";
import type { OutboxHandler } from "../state/dispatch.js";
import type { RecoverReport } from "../state/recover.js";
import type { StateStore } from "../state/store.js";
import type { Clock } from "../time.js";
import type { ToolContext } from "../tools/context.js";
import { connectedVault } from "../vault/grants.js";
import { VaultService } from "../vault/service.js";
import { WebServer } from "../web/server.js";

/**
 * What every optional daemon module (config, vault, push, ...) may provide.
 * startDaemon wires a module only when its field on DaemonServices is set.
 */
export interface DaemonModule {
	/** Called once the socket is live, in MODULE_KEYS order. A throw fails startup. */
	start?(): void | Promise<void>;
	/**
	 * Called on shutdown in reverse order, before the databases close. Bounded
	 * by StartOptions.moduleCloseTimeoutMs so a hung module cannot hold the lock.
	 */
	close?(): void | Promise<void>;
	/** Outbox kinds this module sends (merged with StartOptions.handlers). */
	outboxHandlers?: Record<string, OutboxHandler>;
}

// Each part replaces its alias with an import of its own service type.

/** Unlocked vault and secret provider (plan 6 part C). */
/** The 127.0.0.1 page server for vault input and viewing (plan 6 part C4). */
export type { VaultService, WebServer };
/** Push channels, binding, caps and confirm buttons (plan 6 part D). */
/** Timers, inbox processing and in-process jobs (plan 6 part E). */
/** Unattended harness runs (plan 6 part F). */
/** Fixed workflows over unattended runs (plan 6 part G). */
export { ConfigService, Coordinator, PushService, Runner, Scheduler };

/** Facts about this daemon process, for daemon.status and modules. */
export interface DaemonRuntime {
	home: string;
	socketPath: string;
	pid: number;
	version: string;
	startedAt: string;
	recovered: RecoverReport;
	/** The startup self-check (plan 6 J1); absent while it runs or when skipped. */
	selfcheck?: SelfCheckResult;
	clock: Clock;
	/** Idempotent shutdown, as Daemon.close. */
	close(): Promise<void>;
}

export interface DaemonServices {
	state: StateStore;
	ctx: ToolContext;
	runtime: DaemonRuntime;
	config?: ConfigService;
	vault?: VaultService;
	connectors?: AgentConnectors;
	web?: WebServer;
	push?: PushService;
	runner?: Runner;
	workflows?: Coordinator;
	scheduler?: Scheduler;
}

/** Optional modules in start order (closed in reverse): producers of work last. */
export const MODULE_KEYS = [
	"config",
	"vault",
	"connectors",
	"web",
	"push",
	"runner",
	"workflows",
	"scheduler",
] as const;
export type ModuleKey = (typeof MODULE_KEYS)[number];

/** A module instance, or a factory given the container (state, ctx, runtime, earlier modules). */
export type ModuleOption<K extends ModuleKey> =
	| DaemonServices[K]
	| ((svc: DaemonServices) => DaemonServices[K]);

export type ModuleOptions = { [K in ModuleKey]?: ModuleOption<K> };

/**
 * The modules a production daemon runs, as factories. Each part adds its own
 * line; StartOptions.services overrides a key (set it to undefined to turn the
 * module off in a test).
 */
export const DEFAULT_MODULES: ModuleOptions = {
	config: (svc) => ConfigService.fromServices(svc),
	vault: (svc) =>
		connectedVault(
			new VaultService({ home: svc.runtime.home, clock: svc.runtime.clock }),
			svc.config,
		),
	push: (svc) => PushService.fromServices(svc),
	connectors: (svc) => AgentConnectors.fromServices(svc),
	web: (svc) =>
		svc.vault
			? new WebServer({
					vault: svc.vault,
					home: svc.runtime.home,
					clock: svc.runtime.clock,
					config: svc.config,
				})
			: undefined,
	runner: (svc) => Runner.fromServices(svc),
	workflows: (svc) => Coordinator.fromServices(svc),
	scheduler: (svc) => Scheduler.fromServices(svc),
};
