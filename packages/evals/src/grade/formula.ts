/**
 * Formula citations: `- 2,345.67 美元：\`<ref>\` × 10%`. The expression is
 * parsed by a small recursive-descent parser and evaluated over the resolved
 * ref values; nothing is ever handed to eval/Function.
 *
 *   expr   := term (("+" | "-") term)*
 *   term   := unary (("*" | "/") unary)*
 *   unary  := "-" unary | atom
 *   atom   := ref | literal | "(" expr ")"
 *
 * A literal may carry commas ("1,000") and a percent sign ("10%" = 0.1).
 */
export type Formula =
	| { k: "num"; v: number }
	| { k: "ref"; ref: string }
	| { k: "neg"; e: Formula }
	| { k: "bin"; op: "+" | "-" | "*" | "/"; a: Formula; b: Formula };

type Tok =
	| { t: "num"; v: number }
	| { t: "ref"; ref: string }
	| { t: "op"; op: "+" | "-" | "*" | "/" }
	| { t: "(" }
	| { t: ")" };

const OPS: Record<string, "+" | "-" | "*" | "/"> = {
	"+": "+",
	"-": "-",
	"−": "-",
	"*": "*",
	"×": "*",
	"/": "/",
	"÷": "/",
};
const LIT = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s?[%％]?/;

function tokenize(s: string): Tok[] | null {
	// a sentence-ending full stop after the expression is allowed
	const src = s.trim().replace(/[。.]$/, "");
	const out: Tok[] = [];
	let i = 0;
	while (i < src.length) {
		const ch = src[i] as string;
		if (/\s/.test(ch)) {
			i++;
		} else if (ch === "`") {
			const end = src.indexOf("`", i + 1);
			if (end < 0) return null;
			out.push({ t: "ref", ref: src.slice(i + 1, end) });
			i = end + 1;
		} else if (OPS[ch]) {
			out.push({ t: "op", op: OPS[ch] });
			i++;
		} else if (ch === "(" || ch === "（") {
			out.push({ t: "(" });
			i++;
		} else if (ch === ")" || ch === "）") {
			out.push({ t: ")" });
			i++;
		} else {
			const m = LIT.exec(src.slice(i));
			if (!m) return null;
			const raw = m[0];
			const pct = /[%％]$/.test(raw);
			const v = Number(raw.replace(/[,%％\s]/g, ""));
			out.push({ t: "num", v: pct ? v / 100 : v });
			i += raw.length;
		}
	}
	return out;
}

/**
 * The formula in `s`, or null when `s` is not one: anything besides refs,
 * literals, operators and parentheses, a syntax error, or no binary operator
 * at all (a plain list of refs keeps the any-ref-matches rule).
 */
export function parseFormula(s: string): Formula | null {
	const parsed = tokenize(s);
	if (!parsed || parsed.length === 0) return null;
	const toks: Tok[] = parsed;
	let p = 0;
	let binary = false;
	const peek = () => toks[p];

	function atom(): Formula | null {
		const tok = toks[p++];
		if (!tok) return null;
		if (tok.t === "num") return { k: "num", v: tok.v };
		if (tok.t === "ref") return { k: "ref", ref: tok.ref };
		if (tok.t === "(") {
			const e = expr();
			if (!e || peek()?.t !== ")") return null;
			p++;
			return e;
		}
		return null;
	}
	function unary(): Formula | null {
		const tok = peek();
		if (tok?.t === "op" && tok.op === "-") {
			p++;
			const e = unary();
			return e && { k: "neg", e };
		}
		return atom();
	}
	function chain(
		next: () => Formula | null,
		ops: readonly string[],
	): Formula | null {
		let a = next();
		for (;;) {
			const tok = peek();
			if (!a || tok?.t !== "op" || !ops.includes(tok.op)) return a;
			p++;
			binary = true;
			const b = next();
			if (!b) return null;
			a = { k: "bin", op: tok.op, a, b };
		}
	}
	const term = () => chain(unary, ["*", "/"]);
	function expr(): Formula | null {
		return chain(term, ["+", "-"]);
	}

	const e = expr();
	return e && p === toks.length && binary ? e : null;
}

/** Refs in the order they appear, without repeats. */
export function formulaRefs(f: Formula): string[] {
	const out: string[] = [];
	const walk = (e: Formula): void => {
		if (e.k === "ref") {
			if (!out.includes(e.ref)) out.push(e.ref);
		} else if (e.k === "neg") walk(e.e);
		else if (e.k === "bin") {
			walk(e.a);
			walk(e.b);
		}
	};
	walk(f);
	return out;
}

/** Evaluates `f`; a ref missing from `vals` makes the result NaN. */
export function evalFormula(f: Formula, vals: Map<string, number>): number {
	switch (f.k) {
		case "num":
			return f.v;
		case "ref":
			return vals.get(f.ref) ?? Number.NaN;
		case "neg":
			return -evalFormula(f.e, vals);
		case "bin": {
			const a = evalFormula(f.a, vals);
			const b = evalFormula(f.b, vals);
			if (f.op === "+") return a + b;
			if (f.op === "-") return a - b;
			if (f.op === "*") return a * b;
			return a / b;
		}
	}
}
