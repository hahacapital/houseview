import type { ConfigSnapshot } from "@houseview/protocol";
import type { DaemonModule, DaemonServices } from "../daemon/services.js";
import type { StateStore } from "../state/store.js";
import type { Clock } from "../time.js";
import type { ToolContext } from "../tools/context.js";
import { ConfigStore } from "./store.js";

/** How often the daemon looks for hand edits (plan 6 B1: every minute). */
export const MANUAL_EDIT_CHECK_MS = 60_000;

export interface ConfigServiceOptions {
	home: string;
	clock: Clock;
	state: StateStore;
	/** Tool context, for testers that need the DataEngine. */
	ctx?: ToolContext;
	/** Hand-edit check interval (default MANUAL_EDIT_CHECK_MS). */
	checkMs?: number;
	/** Test seam, passed to ConfigStore. */
	hooks?: ConstructorParameters<typeof ConfigStore>[2];
}

/**
 * Conversational configuration (plan 6 part B): the config files, proposals,
 * apply/undo and the change log. A daemon module (DaemonServices.config).
 */
export class ConfigService implements DaemonModule {
	readonly store: ConfigStore;
	protected readonly o: ConfigServiceOptions;
	private timer: NodeJS.Timeout | undefined;

	constructor(o: ConfigServiceOptions) {
		this.o = o;
		this.store = new ConfigStore(o.home, o.clock, o.hooks);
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

	/** The last valid configuration. */
	config(): ConfigSnapshot {
		return this.store.current();
	}

	/** Look for hand edits now (also run at start and every minute). */
	checkManualEdits(): void {
		this.store.load();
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
}
