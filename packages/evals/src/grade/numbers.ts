import { type NumToken, scanNumbers } from "@houseview/core";
import { type Formula, formulaRefs, parseFormula } from "./formula.js";

export { type NumToken, scanNumbers };

export interface Citation {
	raw: string;
	number: NumToken | null;
	refs: string[];
	/** `- <数字>：<表达式>` with at least one ref and one operator */
	formula: Formula | null;
}

const HEADER = /^\s*(#+\s*)?(出处|来源|Sources)\s*[:：]?\s*$/;

export function splitSources(answer: string): {
	body: string;
	citations: Citation[];
} {
	const lines = answer.split("\n");
	const probe = answer
		.replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, " "))
		.split("\n");
	let idx = -1;
	for (let i = probe.length - 1; i >= 0; i--) {
		if (HEADER.test(probe[i] ?? "")) {
			idx = i;
			break;
		}
	}
	if (idx < 0) return { body: answer, citations: [] };
	const citations: Citation[] = [];
	for (const line of lines.slice(idx + 1)) {
		if (!/^\s*[-*]/.test(line)) continue;
		const refs = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1] as string);
		const tick = line.indexOf("`");
		const before = (tick < 0 ? line : line.slice(0, tick)).replace(
			/^\s*[-*]\s*/,
			"",
		);
		// the colon that ends the number, before any ref (refs hold colons)
		const colon = (tick < 0 ? line : line.slice(0, tick)).search(/[:：]/);
		const f = colon < 0 ? null : parseFormula(line.slice(colon + 1));
		citations.push({
			raw: line.trim(),
			number: extractNumbers(before)[0] ?? null,
			refs,
			formula: f && formulaRefs(f).length > 0 ? f : null,
		});
	}
	return { body: lines.slice(0, idx).join("\n"), citations };
}

export function extractNumbers(text: string): NumToken[] {
	return scanNumbers(splitSources(text).body);
}

export function matchesValue(tok: NumToken, v: number): boolean {
	const x = Math.abs(tok.value * tok.scale);
	const cands = [Math.abs(v)];
	if (tok.percent) cands.push(Math.abs(v * 100));
	const tol = 0.5 * 10 ** -tok.decimals * tok.scale * (1 + 1e-9);
	return cands.some((c) => Math.abs(x - c) <= tol);
}

export function sameNumber(a: NumToken, b: NumToken): boolean {
	if (a.percent !== b.percent) return false;
	const d = Math.min(a.decimals, b.decimals);
	const r = (t: NumToken) => Number((t.value * t.scale).toFixed(d));
	return r(a) === r(b);
}

export function numericLeaves(json: unknown): number[] {
	const out: number[] = [];
	const walk = (x: unknown): void => {
		if (typeof x === "number") {
			if (Number.isFinite(x)) out.push(x);
		} else if (typeof x === "string") {
			if (/^\s*[-+]?\d+(?:\.\d+)?\s*$/.test(x)) out.push(Number(x));
		} else if (Array.isArray(x)) {
			for (const e of x) walk(e);
		} else if (x && typeof x === "object") {
			for (const e of Object.values(x)) walk(e);
		}
	};
	walk(json);
	return out;
}
