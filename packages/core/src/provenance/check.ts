import {
	type Claim,
	type NumberUse,
	parseRef,
	type RefParts,
	zUtc,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import { isoUtc } from "../time.js";
import type { ToolContext } from "../tools/context.js";
import { resolveRef } from "../tools/refs.js";
import { FormulaError, parseFormula } from "./formula.js";
import { type NumToken, SCALES, scanNumbers } from "./numbers.js";

export type CheckStatus =
	| "ok"
	| "missing_ref"
	| "ref_not_found"
	| "mismatch"
	| "bad_formula"
	| "news_text_missing"
	/** An older ref format that resolves to the newest data and so may drift. */
	| "unpinned_ref";

export interface CheckResult {
	claimIndex: number;
	/** Index into the claim's `numbers`; null for a number found only in its text. */
	numberIndex: number | null;
	status: CheckStatus;
	/** The recomputed value, in the units the number was written in. */
	expected?: string;
	/** What the output said: the number's `value`, or the text it was found in. */
	got?: string;
	/** Why it failed, in Chinese, for the rewrite prompt and the run record. */
	detail?: string;
}

export interface CheckReport {
	/** Every number passed and the texts cite every number they contain. */
	ok: boolean;
	/** One result per listed number, then one per uncited number in the text. */
	results: CheckResult[];
}

/** A failure found while checking one number. */
class Fail extends Error {
	constructor(
		readonly status: Exclude<CheckStatus, "ok">,
		detail: string,
		readonly expected?: string,
	) {
		super(detail);
	}
}

interface Written {
	/** The number as written, without scale: "1.2345k" → 1.2345. */
	num: Decimal;
	decimals: number;
	scale: Decimal;
	percent: boolean;
	/** Written with an explicit + or −. */
	signed: boolean;
	/** The digits as written, sign and thousands separators dropped. */
	digits: string;
}

const VALUE_RE =
	/^([+\-−])?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(%|％|万亿|万|亿|千|[kKMB])?$/;

function parseWritten(raw: string): Written | null {
	const m = VALUE_RE.exec(raw.trim());
	if (m === null) return null;
	const [, sign, int, frac, unit] = m;
	const digits = `${(int as string).replace(/,/g, "")}${frac === undefined ? "" : `.${frac}`}`;
	const num = new Decimal(digits);
	return {
		num: sign === "-" || sign === "−" ? num.neg() : num,
		decimals: frac?.length ?? 0,
		scale: new Decimal(unit === undefined ? 1 : (SCALES[unit] ?? 1)),
		percent: unit === "%" || unit === "％",
		signed: sign !== undefined,
		digits,
	};
}

const DECIMAL_RE = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;

function asDecimal(v: unknown): Decimal | null {
	if (typeof v === "number") return Number.isFinite(v) ? new Decimal(v) : null;
	if (typeof v === "string" && DECIMAL_RE.test(v.trim()))
		return new Decimal(v.trim());
	return null;
}

/**
 * Parses a ref and rejects the ones whose value could change after the
 * answer was written: unversioned pos/cash, unpinned chg, and a pf asOf that
 * is not a past instant (resolveRef clamps it to now). A chg instant in the
 * future is already refused by resolveRef.
 */
function stableRef(ctx: ToolContext, ref: string): RefParts {
	let p: RefParts;
	try {
		p = parseRef(ref);
	} catch {
		throw new Fail("ref_not_found", `ref 格式不对：${ref}`);
	}
	if ((p.kind === "pos" || p.kind === "cash") && p.ver === null)
		throw new Fail(
			"unpinned_ref",
			`${ref} 是不带版本的旧格式，可能漂移；请用工具新返回的 ref`,
		);
	if (p.kind === "chg" && p.fromAsOf === null)
		throw new Fail(
			"unpinned_ref",
			`${ref} 是没有固定时刻的旧格式，可能漂移；请用工具新返回的 ref`,
		);
	if (
		p.kind === "pf" &&
		(!zUtc.safeParse(p.asOf).success || p.asOf > isoUtc(ctx.clock()))
	)
		throw new Fail("ref_not_found", `${ref} 的时刻不是过去的时刻`);
	return p;
}

function resolve(ctx: ToolContext, ref: string): unknown {
	try {
		return resolveRef(ctx, ref);
	} catch {
		throw new Fail("ref_not_found", `找不到 ${ref}`);
	}
}

const show = (d: Decimal) => d.toSignificantDigits(15).toString();

/**
 * Whether the written number equals `actual` within its written precision
 * (decision 21): 0.5×10⁻ᵏ for k decimals, times the written scale, plus a
 * relative 1e-9. "pct" compares actual×100; no unit with a "%" allows either.
 * An unsigned number matches the magnitude (direction words live in the text);
 * an explicit sign must agree.
 */
function compare(w: Written, u: NumberUse, actual: Decimal): void {
	const cands =
		u.unit === "pct"
			? [actual.times(100)]
			: u.unit === undefined && w.percent
				? [actual, actual.times(100)]
				: [actual];
	const claimed = w.num.times(w.scale);
	const step = new Decimal(10).pow(-w.decimals).times(0.5).times(w.scale);
	for (const c of cands) {
		const tol = step.plus(c.abs().times(1e-9));
		const diff = w.signed
			? claimed.minus(c).abs()
			: claimed.abs().minus(c.abs()).abs();
		if (diff.lte(tol)) return;
	}
	throw new Fail(
		"mismatch",
		`写的是 ${u.value}，复算得 ${show((cands[0] as Decimal).div(w.scale))}`,
		show((cands[0] as Decimal).div(w.scale)),
	);
}

/** The text a news number may come from, with thousands separators dropped. */
function newsText(ctx: ToolContext, newsId: string, ref: string): string {
	const n = ctx.events.getNews(newsId);
	if (n === null) throw new Fail("ref_not_found", `找不到 ${ref}`);
	return `${n.title}\n${n.summary}`
		.replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
		.replace(/−/g, "-");
}

/** `digits` appears in `text` as a whole number, not as part of a longer one. */
function containsNumber(text: string, digits: string): boolean {
	for (let i = text.indexOf(digits); i >= 0; i = text.indexOf(digits, i + 1)) {
		const before = text[i - 1] ?? "";
		const after = text.slice(i + digits.length, i + digits.length + 2);
		if (/[\d.]/.test(before)) continue;
		if (/^\d|^\.\d/.test(after)) continue;
		return true;
	}
	return false;
}

function checkNumber(ctx: ToolContext, u: NumberUse): void {
	const w = parseWritten(u.value);
	if (u.formula !== undefined) {
		let f: ReturnType<typeof parseFormula>;
		try {
			f = parseFormula(u.formula);
		} catch (e) {
			throw new Fail(
				"bad_formula",
				`公式 ${u.formula}：${(e as Error).message}`,
			);
		}
		if (f.inputs.length === 0)
			throw new Fail(
				"missing_ref",
				`公式 ${u.formula} 没有用到任何输入 ref，数字没有出处`,
			);
		const inputs = u.inputs ?? [];
		const last = f.inputs.at(-1) as number;
		if (last > inputs.length)
			throw new Fail(
				"bad_formula",
				`公式用到 $${last}，但 inputs 只有 ${inputs.length} 个`,
			);
		const values = inputs.map((ref) => {
			const p = stableRef(ctx, ref);
			const v = p.kind === "news" ? null : asDecimal(resolve(ctx, ref));
			if (v === null) throw new Fail("bad_formula", `输入 ${ref} 的值不是数字`);
			return v;
		});
		let result: Decimal;
		try {
			result = f.evaluate(values);
		} catch (e) {
			if (e instanceof FormulaError)
				throw new Fail("bad_formula", `公式 ${u.formula}：${e.message}`);
			throw e;
		}
		if (w === null) throw new Fail("mismatch", `${u.value} 不是一个数字`);
		compare(w, u, result);
		return;
	}
	if (u.ref === undefined)
		throw new Fail("missing_ref", `${u.value} 没有 ref，也没有公式`);
	const p = stableRef(ctx, u.ref);
	if (p.kind === "news") {
		const text = newsText(ctx, p.newsId, u.ref);
		if (w === null) throw new Fail("mismatch", `${u.value} 不是一个数字`);
		if (!containsNumber(text, w.digits))
			throw new Fail(
				"news_text_missing",
				`${u.value} 没有出现在 ${u.ref} 的标题或摘要里`,
			);
		return;
	}
	const actual = asDecimal(resolve(ctx, u.ref));
	if (actual === null) throw new Fail("mismatch", `${u.ref} 的值不是数字`);
	if (w === null) throw new Fail("mismatch", `${u.value} 不是一个数字`);
	compare(w, u, actual);
}

/**
 * Numbers in a claim's text that call for a citation (the eval grader's rules:
 * dates, years, times, quarters, URLs, code spans and plain integers up to 10
 * are skipped).
 */
export function numbersInText(text: string): NumToken[] {
	return scanNumbers(text);
}

/** A number in the text is covered by a listed one of the same magnitude. */
function covered(t: NumToken, listed: Written[]): boolean {
	const x = Math.abs(t.value * t.scale);
	return listed.some((w) => {
		const y = w.num.times(w.scale).abs().toNumber();
		const d = Math.min(t.decimals, w.decimals);
		const s = Math.min(t.scale, w.scale.toNumber());
		return Math.abs(x - y) <= 0.5 * 10 ** -d * s * (1 + 1e-9);
	});
}

/**
 * The provenance check for unattended output (docs/plan.md "出处核对"):
 * every listed number is recomputed from its ref, or from its formula over
 * its input refs, and must match within the written precision; a news
 * number must appear in that item; a number in a claim's text that is not
 * listed has no source. Numbers from model memory therefore never pass.
 */
export function checkClaims(
	ctx: ToolContext,
	claims: readonly Claim[],
): CheckReport {
	const results: CheckResult[] = [];
	claims.forEach((claim, claimIndex) => {
		claim.numbers.forEach((u, numberIndex) => {
			try {
				checkNumber(ctx, u);
				results.push({ claimIndex, numberIndex, status: "ok" });
			} catch (e) {
				if (!(e instanceof Fail)) throw e;
				results.push({
					claimIndex,
					numberIndex,
					status: e.status,
					...(e.expected === undefined ? {} : { expected: e.expected }),
					got: u.value,
					detail: e.message,
				});
			}
		});
		const listed = claim.numbers
			.map((u) => parseWritten(u.value))
			.filter((w): w is Written => w !== null);
		for (const t of numbersInText(claim.text))
			if (!covered(t, listed))
				results.push({
					claimIndex,
					numberIndex: null,
					status: "missing_ref",
					got: t.raw,
					detail: `正文里的 ${t.raw} 没有列在 numbers 里`,
				});
	});
	return { ok: results.every((r) => r.status === "ok"), results };
}
