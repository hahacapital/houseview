import type { Num } from "@houseview/protocol";
import { expect } from "vitest";
import type { ToolContext } from "../../src/tools/context.js";
import { resolveRef } from "../../src/tools/refs.js";

export function collectNums(v: unknown, out: Num[] = []): Num[] {
	if (Array.isArray(v)) for (const x of v) collectNums(x, out);
	else if (v !== null && typeof v === "object") {
		const o = v as Record<string, unknown>;
		if ("ref" in o && "value" in o && typeof o.ref === "string")
			out.push(o as unknown as Num);
		else for (const x of Object.values(o)) collectNums(x, out);
	}
	return out;
}

/** Every number in the result is a Num, and every Num resolves to exactly its value. */
export function expectResolvable(
	ctx: ToolContext,
	out: unknown,
	runId: string,
) {
	const nums = collectNums(out);
	expect(nums.length).toBeGreaterThan(0);
	for (const n of nums) {
		expect(n.ref.startsWith(`bt:${runId}:`), n.ref).toBe(true);
		expect(resolveRef(ctx, n.ref), n.ref).toBe(n.value);
	}
}

/** No bare numbers outside Num objects, except the allowed keys. */
export function bareNumbers(
	v: unknown,
	path = "",
	out: string[] = [],
): string[] {
	if (typeof v === "number") out.push(path);
	else if (Array.isArray(v))
		v.forEach((x, i) => {
			bareNumbers(x, `${path}/${i}`, out);
		});
	else if (v !== null && typeof v === "object") {
		const o = v as Record<string, unknown>;
		if ("ref" in o && "value" in o) return out;
		for (const [k, x] of Object.entries(o)) bareNumbers(x, `${path}/${k}`, out);
	}
	return out;
}
