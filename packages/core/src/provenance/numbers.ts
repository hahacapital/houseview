/**
 * Numbers written in a text, with the rules the eval grader and the
 * provenance checker share: dates, years, times, quarters, code spans, URLs,
 * SEC item labels and small plain integers are not numbers to cite.
 */
export interface NumToken {
	raw: string;
	value: number;
	decimals: number;
	percent: boolean;
	scale: number;
	index: number;
}
const NUM = "[-+−]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?";
// 万亿 before 万/亿; Chinese units may follow a space ("29.7 万亿")
const SUFFIX = "(?: ?[%％]| ?万亿| ?[万亿]|千|[kKMB](?![A-Za-z]))?";
const SUFFIX_END = /(?: ?[%％]| ?万亿| ?[万亿]|千|[kKMB])$/;
const NUM_RE = new RegExp(`${NUM}${SUFFIX}`, "g");
// a URL ends at whitespace, a closing bracket or quote, or any non-ASCII char
const URL_RE = /https?:\/\/[^\s)\]>"'`\u0080-\uffff]+/g;
// Year-less month-day ("11-29", "1-5", "11/29"). Conservative: month 1-12
// and day 1-31 with no digit, dash, slash or dot on either side (so "2026-11-30",
// "120-150", "1-11-29", "29.5-11" are left alone), and not followed by a
// quantity word or unit ("10-20 笔", "11-29%", "3/5 个"), where it is far more
// likely a range or a ratio than a date. 日 and plain words still mask it.
const MONTH_DAY_RE =
	/(?<![\d\-/.])(?:1[0-2]|0?[1-9])[-/](?:3[01]|[12]\d|0?[1-9])(?![\d\-/]|\.\d|\s*[%％万亿千kKMB笔个只股家次天周月倍点元美年份套张手]|\s*[A-Za-z])/g;
const DATE_RES = [
	/\d{4}-\d{2}-\d{2}/g,
	MONTH_DAY_RE,
	/\d{4} ?年/g,
	/(?<!\d)\d{1,2} ?月/g,
	/(?<!\d)\d{1,2} ?日/g,
	/(?<!\d)\d{1,2}:\d{2}(?::\d{2})?/g,
	/\d{4}Q[1-4]/g,
	/Q[1-4]/g,
];
// labels that look like numbers: SEC 8-K items ("Item 5.02", "Items 1.01
// and 9.01") and "24/7"
const LABEL_RES = [
	/\bItems?\s+\d{1,2}\.\d{2}(?:\s*(?:,|and|&|和|、)\s*\d{1,2}\.\d{2})*/gi,
	/(?<!\d)24\/7(?!\d)/g,
];
export const SCALES: Record<string, number> = {
	万亿: 1e12,
	万: 1e4,
	亿: 1e8,
	千: 1e3,
	k: 1e3,
	K: 1e3,
	M: 1e6,
	B: 1e9,
};

function mask(text: string, re: RegExp): string {
	return text.replace(re, (m) => " ".repeat(m.length));
}

/** 扫描已经切好的正文（不再切出处段）。 */
export function scanNumbers(body: string): NumToken[] {
	let s = body;
	s = s.replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length));
	s = s.replace(/`[^`\n]*`/g, (m) => " ".repeat(m.length));
	s = mask(s, URL_RE);
	for (const re of DATE_RES) s = mask(s, re);
	for (const re of LABEL_RES) s = mask(s, re);
	const out: NumToken[] = [];
	for (const m of s.matchAll(NUM_RE)) {
		let raw = m[0];
		let index = m.index ?? 0;
		const prev = s[index - 1] ?? "";
		if (/^[-+−]/.test(raw) && /[A-Za-z0-9]/.test(prev)) {
			raw = raw.slice(1);
			index += 1;
		} else if (/[A-Za-z]/.test(prev)) {
			continue;
		}
		if (s[index - 1] === "-" && /[A-Za-z]/.test(s[index - 2] ?? "")) continue;
		const end = index + raw.length;
		const next = s[end] ?? "";
		const next2 = s[end + 1] ?? "";
		if (/[A-Za-z]/.test(next) || (next === "-" && /[A-Za-z]/.test(next2)))
			continue;
		const suffix = SUFFIX_END.exec(raw)?.[0] ?? "";
		const unit = suffix.trim();
		const percent = unit === "%" || unit === "％";
		const scale = SCALES[unit] ?? 1;
		const numPart = raw.slice(0, raw.length - suffix.length);
		const clean = numPart.replace(/,/g, "").replace("−", "-");
		const value = Number.parseFloat(clean);
		const decimals = (clean.split(".")[1] ?? "").length;
		const plain = !percent && scale === 1 && decimals === 0;
		if (plain) {
			const abs = Math.abs(value);
			if (
				!numPart.includes(",") &&
				/^\d{4}$/.test(clean.replace(/^[-+]/, "")) &&
				abs >= 1900 &&
				abs <= 2100
			)
				continue;
			if (abs <= 10) continue;
			// line-start ordinal
			const ls = s.lastIndexOf("\n", index - 1) + 1;
			if (
				/^\s*$/.test(s.slice(ls, index)) &&
				/^[.)）、．]/.test(next) &&
				!/\d/.test(next2)
			)
				continue;
		}
		out.push({ raw, value, decimals, percent, scale, index });
	}
	return out;
}
