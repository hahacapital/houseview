import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import {
	Coordinator,
	type CoordinatorOptions,
	type WorkflowStatus,
} from "../../src/orchestrator/coordinator.js";
import { Runner } from "../../src/runner/runner.js";
import { OutboxDispatcher } from "../../src/state/dispatch.js";
import { schedulerEnv } from "./scheduler-env.js";

const FIX = fileURLToPath(new URL("../fixtures/", import.meta.url));
export const FAKE_CLAUDE = join(FIX, "fake-claude.mjs");
export const PLUGIN = fileURLToPath(
	new URL("../../../../plugin", import.meta.url),
);

/** One scripted answer of a fake step run (fake-claude.mjs FAKE_SCRIPT). */
export interface Round {
	output: unknown;
	cost?: number;
	sleep_ms?: number;
	trap_term?: boolean;
	text?: string;
}

export const ok = (data: unknown, claims: unknown[] = []) => ({
	output: { status: "ok", data, claims },
});

export const DATA = {
	macro: {
		summary: "利率维持高位",
		factors: [{ name: "联邦基金利率", direction: "negative", note: "偏紧" }],
	},
	stock: {
		summary: "NVDA 财报后上涨",
		symbols: [{ symbol: "NVDA", summary: "财报后一天收盘上涨" }],
	},
	news: {
		summary: "NVDA 发布季度财报",
		items: [
			{
				title: "NVDA 8-K",
				ref: "news:sec_edgar:abc",
				symbols: ["NVDA"],
				point: "财报公告",
			},
		],
	},
	book: {
		summary: "NVDA 占组合 4.2%，影响有限",
		positions: [{ symbol: "NVDA", held: true, note: "按当前股数估算" }],
	},
};

/** A step script where every step answers ok with DATA. */
export function okScript(over: Record<string, Round[]> = {}) {
	return {
		macro: [ok(DATA.macro)],
		stock: [ok(DATA.stock)],
		news: [ok(DATA.news)],
		book: [ok(DATA.book)],
		...over,
	};
}

/**
 * A daemon container (schedulerEnv) with a real Runner driving fake-claude
 * by a per-step script, and a Coordinator on top.
 */
export function workflowEnv(
	script: Record<string, Round[]>,
	o: CoordinatorOptions & { start?: string } = {},
) {
	const e = schedulerEnv(o.start ? { start: o.start } : {});
	const marker = join(e.home, "marker.jsonl");
	const scriptFile = join(e.home, "script.json");
	writeFileSync(scriptFile, JSON.stringify(script));
	const fake = {
		FAKE_MARKER: marker,
		FAKE_SCRIPT: scriptFile,
		FAKE_STATE_DIR: e.home,
	};
	const runner = new Runner(e.svc, {
		bins: { claude: FAKE_CLAUDE },
		pluginDir: PLUGIN,
		mcpServer: { command: "node", args: ["/nonexistent/shim.mjs"] },
		baseEnv: { ...process.env, ...fake },
		passEnv: Object.keys(fake),
		killGraceMs: 300,
	});
	e.svc.runner = runner;
	const coordinator = new Coordinator(e.svc, runner, o);
	e.svc.workflows = coordinator;
	const dispatcher = new OutboxDispatcher(e.state, runner.outboxHandlers);
	/** Every fake run so far: {args, env, cwd, mcp}, with the prompt and step. */
	const markers = () =>
		existsSync(marker)
			? readFileSync(marker, "utf8")
					.trim()
					.split("\n")
					.map((l) => {
						const m = JSON.parse(l);
						const prompt: string = m.args[m.args.indexOf("-p") + 1];
						const step = /步骤：([a-z_]+)/.exec(prompt)?.[1];
						return { ...m, prompt, step };
					})
			: [];
	const status = (runId: string): WorkflowStatus | undefined =>
		coordinator.get(runId)?.status;
	/** Deliver spawn rows and wait for the runs, until the run stops running. */
	async function drive(runId: string, waves = 10): Promise<WorkflowStatus> {
		for (let i = 0; i < waves; i++) {
			await dispatcher.tick();
			await runner.idle();
			const s = status(runId);
			if (s !== "running") return s as WorkflowStatus;
		}
		return status(runId) as WorkflowStatus;
	}
	const stepJob = (runId: string, step: string) => {
		const j = e.state
			.listChildJobs(runId)
			.find((c) => (c.payload as { step: string }).step === step);
		expect(j).toBeDefined();
		return j as NonNullable<typeof j>;
	};
	return {
		...e,
		e,
		runner,
		coordinator,
		dispatcher,
		markers,
		drive,
		status,
		stepJob,
	};
}

export async function until(f: () => boolean, ms = 8000): Promise<void> {
	const end = Date.now() + ms;
	while (!f()) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 25));
	}
}
