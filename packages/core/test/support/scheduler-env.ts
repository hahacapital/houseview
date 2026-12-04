import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach } from "vitest";
import { ConfigService } from "../../src/config/service.js";
import type { DaemonServices } from "../../src/daemon/services.js";
import type { PushMessage } from "../../src/push/channel.js";
import type { EnqueueOptions, PushEnqueuer } from "../../src/scheduler/push.js";
import {
	Scheduler,
	type SchedulerOptions,
	type UnattendedRunner,
} from "../../src/scheduler/scheduler.js";
import { StateStore } from "../../src/state/store.js";
import { EventStore } from "../../src/store/events.js";
import { Ledger } from "../../src/store/ledger.js";
import { SqliteSeriesStore } from "../../src/store/series.js";
import type { ToolContext } from "../../src/tools/context.js";

export interface Sent {
	message: PushMessage;
	key: string;
	o: EnqueueOptions | undefined;
}

/** Stands in for D2's PushService: dedupes on key + content like its outbox key. */
export class FakePush implements PushEnqueuer {
	readonly sent: Sent[] = [];
	private readonly seen = new Set<string>();
	enqueue(message: PushMessage, key: string, o?: EnqueueOptions) {
		const k = `push:${key}:${createHash("sha256")
			.update(`tg${message.title}${message.body}`)
			.digest("hex")
			.slice(0, 16)}`;
		if (this.seen.has(k)) return "duplicate" as const;
		this.seen.add(k);
		this.sent.push({ message, key, o });
		return "queued" as const;
	}
}

export class FakeRunner implements UnattendedRunner {
	readonly started: string[] = [];
	constructor(private readonly state: StateStore) {}
	startJob(job: { id: string }): void {
		this.started.push(job.id);
		const a = this.state.beginJobRun(job.id);
		this.state.endJobRun(a.id, { outcome: "succeeded" });
	}
}

type EngineCall = (method: string, params: unknown) => Promise<unknown>;

const cleanup: (() => unknown)[] = [];
afterEach(() => {
	for (const f of cleanup.splice(0).reverse()) f();
});

/**
 * A daemon's service container on a temp home with a real ConfigService,
 * state, ledger and series stores; the clock is set with `at(...)`.
 */
export function schedulerEnv(
	o: {
		files?: Record<string, string>;
		engine?: EngineCall;
		runner?: boolean;
		scheduler?: SchedulerOptions;
		start?: string;
	} = {},
) {
	const home = mkdtempSync(join(tmpdir(), "hv-sched-"));
	mkdirSync(join(home, "config"), { recursive: true });
	for (const [f, text] of Object.entries(o.files ?? {}))
		writeFileSync(join(home, "config", `${f}.yaml`), text);
	let now = DateTime.fromISO(o.start ?? "2026-12-03T07:00:00Z", {
		zone: "utc",
	});
	const clock = () => now;
	const state = new StateStore(join(home, "state", "state.sqlite"), clock);
	mkdirSync(join(home, "series"), { recursive: true });
	const db = join(home, "series", "series.sqlite");
	const series = new SqliteSeriesStore(db);
	const events = new EventStore(db);
	const engineCalls: unknown[] = [];
	const engine: EngineCall =
		o.engine ??
		(async (m, p) => {
			engineCalls.push([m, p]);
			return { date: "2026-12-02", value: false, previous: null, parts: {} };
		});
	const ctx = {
		ledger: new Ledger(home),
		series,
		events,
		clock,
		home,
		dataengine: { call: engine },
	} as unknown as ToolContext;
	const config = new ConfigService({
		home,
		clock,
		state,
		ctx,
		localZone: "UTC",
	});
	config.store.load();
	const push = new FakePush();
	const svc = {
		state,
		ctx,
		config,
		push,
		runtime: {
			home,
			socketPath: join(home, "run", "x.sock"),
			pid: process.pid,
			version: "test",
			startedAt: "2026-12-03T00:00:00Z",
			recovered: {},
			clock,
			close: async () => {},
		},
	} as unknown as DaemonServices;
	ctx.services = svc;
	if (o.runner) svc.runner = new FakeRunner(state) as never;
	const scheduler = new Scheduler(svc, o.scheduler);
	svc.scheduler = scheduler;
	cleanup.push(async () => {
		await scheduler.close();
		config.close();
		state.close();
		series.close();
		events.close();
		rmSync(home, { recursive: true, force: true });
	});
	const writeConfig = (f: string, text: string) => {
		writeFileSync(join(home, "config", `${f}.yaml`), text);
		config.checkManualEdits();
	};
	const logLines = (): Record<string, unknown>[] => {
		try {
			return readFileSync(join(home, "logs", "scheduler.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l));
		} catch {
			return [];
		}
	};
	return {
		home,
		state,
		svc,
		ctx,
		config,
		push,
		scheduler,
		engineCalls,
		writeConfig,
		logLines,
		at(iso: string) {
			now = DateTime.fromISO(iso, { zone: "utc" });
		},
		now: () => now,
		/** Pending inbox rows of a source (claims them). */
		claim(source: string) {
			return state.inboxClaim(1000, [source]);
		},
	};
}
