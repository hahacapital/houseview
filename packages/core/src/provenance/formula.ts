import { Decimal } from "decimal.js";

/** A formula that is not numbers, + - * /, parentheses and $1…$n, or cannot be evaluated. */
export class FormulaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FormulaError";
	}
}

type Node =
	| { k: "num"; v: Decimal }
	| { k: "in"; i: number }
	| { k: "neg"; a: Node }
	| { k: "op"; op: "+" | "-" | "*" | "/"; a: Node; b: Node };

type Tok = { t: "num"; v: string } | { t: "in"; i: number } | { t: string };

const MAX_LEN = 200;

function tokenize(src: string): Tok[] {
	if (src.length > MAX_LEN) throw new FormulaError("公式太长");
	const out: Tok[] = [];
	let i = 0;
	while (i < src.length) {
		const c = src[i] as string;
		if (c === " " || c === "\t") {
			i++;
			continue;
		}
		const rest = src.slice(i);
		const num = /^\d+(?:\.\d+)?/.exec(rest);
		if (num) {
			out.push({ t: "num", v: num[0] });
			i += num[0].length;
			continue;
		}
		const inp = /^\$(\d{1,2})/.exec(rest);
		if (inp) {
			const n = Number(inp[1]);
			if (n < 1) throw new FormulaError("输入从 $1 开始");
			out.push({ t: "in", i: n });
			i += inp[0].length;
			continue;
		}
		if ("+-*/()".includes(c)) {
			// "**" is not multiplication twice
			if (c === "*" && src[i + 1] === "*") throw new FormulaError("不支持 **");
			out.push({ t: c });
			i++;
			continue;
		}
		throw new FormulaError(`公式里不能有「${c}」`);
	}
	return out;
}

/** Recursive descent: expr = term (± term)*; term = unary (*|/ unary)*; unary = [±] unary | atom. */
function parse(toks: Tok[]): Node {
	let p = 0;
	const peek = () => toks[p]?.t;
	const expr = (): Node => {
		let a = term();
		for (let op = peek(); op === "+" || op === "-"; op = peek()) {
			p++;
			a = { k: "op", op, a, b: term() };
		}
		return a;
	};
	const term = (): Node => {
		let a = unary();
		for (let op = peek(); op === "*" || op === "/"; op = peek()) {
			p++;
			a = { k: "op", op, a, b: unary() };
		}
		return a;
	};
	const unary = (): Node => {
		const t = peek();
		if (t === "-" || t === "+") {
			p++;
			const a = unary();
			return t === "-" ? { k: "neg", a } : a;
		}
		return atom();
	};
	const atom = (): Node => {
		const tok = toks[p++];
		if (tok === undefined) throw new FormulaError("公式不完整");
		if ("v" in tok) return { k: "num", v: new Decimal(tok.v) };
		if ("i" in tok) return { k: "in", i: tok.i };
		if (tok.t === "(") {
			const a = expr();
			if (toks[p++]?.t !== ")") throw new FormulaError("括号不配对");
			return a;
		}
		throw new FormulaError(`公式在「${tok.t}」处不完整`);
	};
	const root = expr();
	if (p !== toks.length) throw new FormulaError("公式有多余的部分");
	return root;
}

export interface Formula {
	/** The $n numbers the formula uses, ascending, without repeats. */
	inputs: number[];
	/** Evaluates with `values[0]` as $1; throws FormulaError on division by zero. */
	evaluate(values: readonly Decimal[]): Decimal;
}

/** Parses `src` without evaluating anything; throws FormulaError. */
export function parseFormula(src: string): Formula {
	const root = parse(tokenize(src));
	const used = new Set<number>();
	const walk = (n: Node): void => {
		if (n.k === "in") used.add(n.i);
		else if (n.k === "neg") walk(n.a);
		else if (n.k === "op") {
			walk(n.a);
			walk(n.b);
		}
	};
	walk(root);
	const evaluate = (values: readonly Decimal[]): Decimal => {
		const ev = (n: Node): Decimal => {
			switch (n.k) {
				case "num":
					return n.v;
				case "in": {
					const v = values[n.i - 1];
					if (v === undefined)
						throw new FormulaError(`$${n.i} 没有对应的输入 ref`);
					return v;
				}
				case "neg":
					return ev(n.a).neg();
				case "op": {
					const a = ev(n.a);
					const b = ev(n.b);
					if (n.op === "+") return a.plus(b);
					if (n.op === "-") return a.minus(b);
					if (n.op === "*") return a.times(b);
					if (b.isZero()) throw new FormulaError("除以零");
					return a.div(b);
				}
			}
		};
		return ev(root);
	};
	return { inputs: [...used].sort((a, b) => a - b), evaluate };
}

/** Parses and evaluates `src` with `values[0]` as $1. */
export function evalFormula(
	src: string,
	values: readonly (Decimal | string)[],
): Decimal {
	return parseFormula(src).evaluate(values.map((v) => new Decimal(v)));
}
