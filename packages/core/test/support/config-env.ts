import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DateTime } from "luxon";
import { afterEach } from "vitest";
import {
	ConfigService,
	type ConfigServiceOptions,
} from "../../src/config/service.js";
import type { DaemonServices } from "../../src/daemon/services.js";
import { StateStore } from "../../src/state/store.js";
import type { ToolContext } from "../../src/tools/context.js";
import { callTool, ToolError } from "../../src/tools/registry.js";

// biome-ignore lint/suspicious/noExplicitAny: tests read arbitrary result shapes
export type Loose = Record<string, any>;

/** A ConfigService on a temp home, reached through callTool like the daemon does. */
export const NOW = DateTime.fromISO("2026-12-03T10:00:00Z", { zone: "utc" });
const cleanup: (() => unknown)[] = [];
afterEach(() => {
	for (const f of cleanup.splice(0).reverse()) f();
});

type EngineCall = (method: string, params: unknown) => Promise<unknown>;

export function setup(
	o: {
		engine?: EngineCall;
		files?: Record<string, string>;
		service?: Partial<ConfigServiceOptions>;
	} = {},
) {
	const home = mkdtempSync(join(tmpdir(), "hv-propose-"));
	mkdirSync(join(home, "config"));
	for (const [f, text] of Object.entries(o.files ?? {}))
		writeFileSync(join(home, "config", `${f}.yaml`), text);
	let now = NOW;
	const clock = () => now;
	const state = new StateStore(join(home, "state", "state.sqlite"), clock);
	const calls: unknown[] = [];
	const engine: EngineCall =
		o.engine ??
		(async (m, p) => {
			calls.push([m, p]);
			return { date: "2026-12-02", value: true, previous: null, parts: {} };
		});
	const ctx = {
		clock,
		home,
		dataengine: { call: engine },
	} as unknown as ToolContext;
	const svc = new ConfigService({
		home,
		clock,
		state,
		ctx,
		localZone: "Asia/Shanghai",
		...o.service,
	});
	svc.store.load();
	ctx.services = { config: svc } as unknown as DaemonServices;
	cleanup.push(() => {
		svc.close();
		state.close();
		rmSync(home, { recursive: true, force: true });
	});
	const call = (
		name: string,
		args: unknown,
		scopes: "all" | ["config"] = "all",
		client?: string,
	) => callTool(ctx, name, args, scopes, { client });
	return {
		home,
		state,
		svc,
		ctx,
		calls,
		call,
		propose: (change: unknown, client?: string) =>
			call("config_propose", { change }, "all", client) as Promise<{
				proposal_id: string;
				expires_at: string;
				preview: Loose;
			}>,
		advance: (s: number) => {
			now = now.plus({ seconds: s });
		},
	};
}

export async function codeOf(p: Promise<unknown>) {
	try {
		await p;
		return null;
	} catch (e) {
		if (e instanceof ToolError) return [e.code, e.rpcCode, e.message] as const;
		throw e;
	}
}
