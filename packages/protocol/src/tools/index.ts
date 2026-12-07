import { z } from "zod";
import type { Scope } from "../scopes.js";
import { BACKTEST_TOOLS } from "./backtest.js";
import { CONFIG_TOOLS } from "./config.js";
import { CONNECTORS_TOOLS } from "./connectors.js";
import { READ_TOOLS } from "./read.js";
import { RECORDS_TOOLS } from "./records.js";
import { RUNS_TOOLS } from "./runs.js";
import { VAULT_TOOLS } from "./vault.js";

/** A number in a tool result: value plus a ref that `resolveRef` can recompute. */
export const zNum = z.object({
	value: z.union([z.string(), z.number()]).nullable(),
	ref: z.string(),
});
export type Num = z.infer<typeof zNum>;

export interface ToolSpec {
	name: string;
	scope: Scope;
	description: string;
	input: z.ZodObject;
	/** Main agent only; true exactly when `scope` is in MAIN_ONLY_SCOPES (tested). */
	mainOnly?: boolean;
	/** The harness must ask the user every time (Claude Code permission "ask"). */
	confirm?: boolean;
	/**
	 * Only reads data: tools/list marks it `readOnlyHint`, which Codex's default
	 * MCP approval mode runs without asking (also under `codex exec`). Never on a
	 * main-only or confirm tool, and only on READ_TOOLS and BACKTEST_TOOLS (tested).
	 */
	readOnly?: true;
	/**
	 * Registered so scopes and confirmation can be wired and tested, but not
	 * offered to agents yet: left out of TOOL_SPECS, hence tools/list and the
	 * plugin bundle. The part that implements the tool deletes this flag.
	 */
	placeholder?: true;
}

/**
 * Every registered tool, one file per group. A new group adds one line here
 * and one in core/src/tools/registry.ts; parts that fill an existing group
 * only edit that group's file.
 */
export const ALL_TOOL_SPECS: readonly ToolSpec[] = [
	...READ_TOOLS,
	...BACKTEST_TOOLS,
	...CONFIG_TOOLS,
	...VAULT_TOOLS,
	...CONNECTORS_TOOLS,
	...RUNS_TOOLS,
	...RECORDS_TOOLS,
];

/** The tools offered to agents (tools/list, plugin bundle, evals). */
export const TOOL_SPECS: readonly ToolSpec[] = ALL_TOOL_SPECS.filter(
	(t) => !t.placeholder,
);

export function findToolSpec(name: string): ToolSpec | undefined {
	return ALL_TOOL_SPECS.find((t) => t.name === name);
}

/**
 * Tools the harness must confirm every time. Plan 5's Claude Code permission
 * settings are generated from this; never hand-write the names.
 */
export function TOOLS_NEEDING_CONFIRM(): string[] {
	return ALL_TOOL_SPECS.filter((t) => t.confirm).map((t) => t.name);
}

export function toolJsonSchema(spec: ToolSpec): object {
	return z.toJSONSchema(spec.input, { io: "input" });
}

/** Tools marked read-only, i.e. the ones Codex runs without asking. */
export function READ_ONLY_TOOLS(): string[] {
	return ALL_TOOL_SPECS.filter((t) => t.readOnly).map((t) => t.name);
}

/** MCP tool annotations: only read-only tools get any, so every other tool keeps Codex's prompt. */
export function toolAnnotations(
	spec: ToolSpec,
): { readOnlyHint: true } | undefined {
	return spec.readOnly ? { readOnlyHint: true } : undefined;
}

/** One tools/list entry, the same from the daemon and from the shim's offline fallback. */
export function toolListEntry(spec: ToolSpec): {
	name: string;
	description: string;
	inputSchema: object;
	annotations?: { readOnlyHint: true };
} {
	const annotations = toolAnnotations(spec);
	return {
		name: spec.name,
		description: spec.description,
		inputSchema: toolJsonSchema(spec),
		...(annotations ? { annotations } : {}),
	};
}
