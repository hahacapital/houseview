import { Decimal } from "decimal.js";

/**
 * The one formula parser, shared by the provenance checker and the eval
 * grader. Two dialects over the same grammar and literals:
 *
 * - inputs (`parseFormula`, `evalFormula`): `$1 / $2 - 1`, where `$n` is the
 *   n-th input ref listed beside the formula; throws FormulaError.
 * - citation (`parseCitationFormula`): `` `<ref>` × 10% `` in an answer's
 *   source list, where refs are written inline in backticks; null when the
 *   text is not a formula, and at least one binary operator is required (a
 *   plain list of refs keeps the any-ref-matches rule).
 *
 *   expr   := term (("+" | "-") term)*
 *   term   := unary (("*" | "/") unary)*
 *   unary  := ("-" | "+") unary | atom
 *   atom   := number | $n | `ref` | "(" expr ")"
 *
 * A number may carry thousands commas ("1,000") and a percent sign ("10%" =
 * 0.1); × ÷ − and full-width parentheses are operators too; one full stop
 * may end the expression. Nothing is ever handed to eval/Function.
 */

/** A formula that is not numbers, + - * /, parentheses and $1…$n, or cannot be evaluated. */
export class FormulaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FormulaError";
	}
}

type Op = "+" | "-" | "*" | "/";

export type FormulaNode =
	| { k: "num"; v: Decimal }
	| { k: "in"; i: number }
	| { k: "ref"; ref: string }
	| { k: "neg"; a: FormulaNode }
	| { k: "op"; op: Op; a: FormulaNode; b: FormulaNode };

type Tok =
	| { t: "num"; v: Decimal }
	| { t: "in"; i: number }
	| { t: "ref"; ref: string }
	| { t: "op"; op: Op }
	| { t: "(" }
	| { t: ")" };

const OPS: Record<string, Op> = {
	"+": "+",
	"-": "-",
	"−": "-",
	"*": "*",
	"×": "*",
	"/": "/",
	"÷": "/",
};
const LIT = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s?[%％])?/;

interface Dialect {
	/** `$n` inputs */
	inputs: boolean;
	/** `` `ref` `` inline refs */
	refs: boolean;
	maxLen: number;
}
const INPUTS: Dialect = { inputs: true, refs: false, maxLen: 200 };
const CITATION: Dialect = { inputs: false, refs: true, maxLen: 4000 };

function tokenize(s: string, d: Dialect): Tok[] {
	if (s.length > d.maxLen) throw new FormulaError("公式太长");
	// a sentence-ending full stop after the expression is allowed
	const src = s.trim().replace(/[。.]$/, "");
	const out: Tok[] = [];
	let i = 0;
	while (i < src.length) {
		const c = src[i] as string;
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		const rest = src.slice(i);
		if (c === "`" && d.refs) {
			const end = src.indexOf("`", i + 1);
			if (end < 0) throw new FormulaError("ref 的反引号不配对");
			out.push({ t: "ref", ref: src.slice(i + 1, end) });
			i = end + 1;
			continue;
		}
		const inp = d.inputs ? /^\$(\d{1,2})/.exec(rest) : null;
		if (inp) {
			const n = Number(inp[1]);
			if (n < 1) throw new FormulaError("输入从 $1 开始");
			out.push({ t: "in", i: n });
			i += inp[0].length;
			continue;
		}
		const op = OPS[c];
		if (op) {
			// "**" is not multiplication twice
			if (c === "*" && src[i + 1] === "*") throw new FormulaError("不支持 **");
			out.push({ t: "op", op });
			i++;
			continue;
		}
		if (c === "(" || c === "（") {
			out.push({ t: "(" });
			i++;
			continue;
		}
		if (c === ")" || c === "）") {
			out.push({ t: ")" });
			i++;
			continue;
		}
		const m = LIT.exec(rest);
		if (m) {
			const raw = m[0];
			const v = new Decimal(raw.replace(/[,%％\s]/g, ""));
			out.push({ t: "num", v: /[%％]$/.test(raw) ? v.div(100) : v });
			i += raw.length;
			continue;
		}
		throw new FormulaError(`公式里不能有「${c}」`);
	}
	return out;
}

/** Recursive descent over `toks`; `binary` reports whether any binary operator was seen. */
function parse(toks: Tok[]): { root: FormulaNode; binary: boolean } {
	let p = 0;
	let binary = false;
	const peek = () => toks[p];
	const chain = (next: () => FormulaNode, ops: readonly Op[]): FormulaNode => {
		let a = next();
		for (let tok = peek(); tok?.t === "op" && ops.includes(tok.op); ) {
			p++;
			binary = true;
			a = { k: "op", op: tok.op, a, b: next() };
			tok = peek();
		}
		return a;
	};
	const expr = (): FormulaNode => chain(term, ["+", "-"]);
	const term = (): FormulaNode => chain(unary, ["*", "/"]);
	const unary = (): FormulaNode => {
		const t = peek();
		if (t?.t === "op" && (t.op === "-" || t.op === "+")) {
			p++;
			const a = unary();
			return t.op === "-" ? { k: "neg", a } : a;
		}
		return atom();
	};
	const atom = (): FormulaNode => {
		const tok = toks[p++];
		if (tok === undefined) throw new FormulaError("公式不完整");
		if (tok.t === "num") return { k: "num", v: tok.v };
		if (tok.t === "in") return { k: "in", i: tok.i };
		if (tok.t === "ref") return { k: "ref", ref: tok.ref };
		if (tok.t === "(") {
			const a = expr();
			if (toks[p++]?.t !== ")") throw new FormulaError("括号不配对");
			return a;
		}
		throw new FormulaError(
			`公式在「${tok.t === "op" ? tok.op : tok.t}」处不完整`,
		);
	};
	const root = expr();
	if (p !== toks.length) throw new FormulaError("公式有多余的部分");
	return { root, binary };
}

/** Evaluates `n`; `leaf` gives the value of an input or ref node. */
function evaluate(
	n: FormulaNode,
	leaf: (n: { k: "in"; i: number } | { k: "ref"; ref: string }) => Decimal,
	divZero: (a: Decimal) => Decimal,
): Decimal {
	const ev = (n: FormulaNode): Decimal => {
		switch (n.k) {
			case "num":
				return n.v;
			case "in":
			case "ref":
				return leaf(n);
			case "neg":
				return ev(n.a).neg();
			case "op": {
				const a = ev(n.a);
				const b = ev(n.b);
				if (n.op === "+") return a.plus(b);
				if (n.op === "-") return a.minus(b);
				if (n.op === "*") return a.times(b);
				if (b.isZero()) return divZero(a);
				return a.div(b);
			}
		}
	};
	return ev(n);
}

function walk(n: FormulaNode, f: (n: FormulaNode) => void): void {
	f(n);
	if (n.k === "neg") walk(n.a, f);
	else if (n.k === "op") {
		walk(n.a, f);
		walk(n.b, f);
	}
}

// ---- inputs dialect (provenance) ----

export interface Formula {
	/** The $n numbers the formula uses, ascending, without repeats. */
	inputs: number[];
	/** Evaluates with `values[0]` as $1; throws FormulaError on division by zero. */
	evaluate(values: readonly Decimal[]): Decimal;
}

/** Parses `src` without evaluating anything; throws FormulaError. */
export function parseFormula(src: string): Formula {
	const { root } = parse(tokenize(src, INPUTS));
	const used = new Set<number>();
	walk(root, (n) => {
		if (n.k === "in") used.add(n.i);
	});
	return {
		inputs: [...used].sort((a, b) => a - b),
		evaluate: (values) =>
			evaluate(
				root,
				(n) => {
					const v = n.k === "in" ? values[n.i - 1] : undefined;
					if (v === undefined)
						throw new FormulaError(
							`$${n.k === "in" ? n.i : "?"} 没有对应的输入 ref`,
						);
					return v;
				},
				() => {
					throw new FormulaError("除以零");
				},
			),
	};
}

/** Parses and evaluates `src` with `values[0]` as $1. */
export function evalFormula(
	src: string,
	values: readonly (Decimal | string)[],
): Decimal {
	return parseFormula(src).evaluate(values.map((v) => new Decimal(v)));
}

// ---- citation dialect (eval grader) ----

/** A parsed citation formula; opaque outside this module. */
export interface CitationFormula {
	readonly root: FormulaNode;
}

/**
 * The formula in `s`, or null when `s` is not one: anything besides refs,
 * literals, operators and parentheses, a syntax error, or no binary operator
 * at all.
 */
export function parseCitationFormula(s: string): CitationFormula | null {
	try {
		const toks = tokenize(s, CITATION);
		if (toks.length === 0) return null;
		const { root, binary } = parse(toks);
		return binary ? { root } : null;
	} catch (e) {
		if (e instanceof FormulaError) return null;
		throw e;
	}
}

/** Refs in the order they appear, without repeats. */
export function formulaRefs(f: CitationFormula): string[] {
	const out: string[] = [];
	walk(f.root, (n) => {
		if (n.k === "ref" && !out.includes(n.ref)) out.push(n.ref);
	});
	return out;
}

/** Evaluates `f`; a ref missing from `vals` makes the result NaN, x/0 is ±Infinity (0/0 NaN). */
export function evalCitationFormula(
	f: CitationFormula,
	vals: Map<string, number>,
): number {
	try {
		return evaluate(
			f.root,
			(n) => {
				const v = n.k === "ref" ? vals.get(n.ref) : undefined;
				if (v === undefined || !Number.isFinite(v)) throw new NonFinite(v);
				return new Decimal(v);
			},
			(a) => {
				throw new NonFinite(
					a.isZero() ? Number.NaN : a.isNeg() ? -Infinity : Infinity,
				);
			},
		).toNumber();
	} catch (e) {
		if (e instanceof NonFinite) return e.v ?? Number.NaN;
		throw e;
	}
}

/** Short-circuits a citation evaluation that left the finite numbers. */
class NonFinite {
	constructor(readonly v: number | undefined) {}
}
