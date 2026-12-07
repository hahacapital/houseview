import type { NumberUse } from "@houseview/protocol";

/**
 * Fitting earlier steps' results into a step's prompt (backlog #93).
 *
 * zRunSpec caps a prompt at RUN_PROMPT_MAX characters, and the prompt goes
 * to the harness on its command line, where Linux allows one argument at
 * most 128 KiB (MAX_ARG_STRLEN): 20 000 CJK characters are already ~60 KB
 * of UTF-8, and codex gets the skill text in front of the prompt. So the
 * cap stays, and a step's inputs are fitted to what is left of it instead:
 *
 * 1. as before, when everything fits: the data pretty-printed, then the
 *    numbers the inputs' claims list;
 * 2. else the numbers come first (they are what the step cites, ref copied
 *    as is), and only as many as leave room for some data, each step's in
 *    turn; the rest are counted as left out;
 * 3. the data goes compact, then its prose is cut ever shorter, then long
 *    lists keep only their first items, until it fits; identifier fields
 *    (ref, symbol, symbols) are never cut. Every cut says so in the text;
 * 4. if even that does not fit, the data is left out with a note.
 */

/** Fields of step data that hold identifiers, not prose: a news ref, tickers. */
const ID_FIELDS: ReadonlySet<string> = new Set(["ref", "symbol", "symbols"]);

/**
 * Whether field `k` of step data holds identifiers (never cut, nor checked
 * as prose): a string or list of strings under an identifier name. The
 * stock step's `symbols` is a list of objects with prose in them, so not.
 */
export function isIdentifier(k: string, v: unknown): boolean {
	return (
		ID_FIELDS.has(k) &&
		(typeof v === "string" ||
			(Array.isArray(v) && v.every((x) => typeof x === "string")))
	);
}

/** Marks a text cut short. */
export const CUT_MARK = "…（已截断）";

/** At least this much of the budget is kept for the data when numbers are cut. */
const MIN_DATA = 3000;

/**
 * Text and list limits tried in turn, loosest first: texts are cut short
 * before any list item goes, so every news item (and its ref) stays as
 * long as it can.
 */
const LADDER: readonly [number, number][] = [
	[Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
	[1000, Number.POSITIVE_INFINITY],
	[500, Number.POSITIVE_INFINITY],
	[300, Number.POSITIVE_INFINITY],
	[200, Number.POSITIVE_INFINITY],
	[120, Number.POSITIVE_INFINITY],
	[80, Number.POSITIVE_INFINITY],
	[60, Number.POSITIVE_INFINITY],
	[40, Number.POSITIVE_INFINITY],
	[40, 10],
	[20, 10],
	[20, 5],
	[20, 3],
	[20, 1],
];

interface Cuts {
	texts: number;
	items: number;
}

/** `v` with prose cut to `maxText` characters and lists to `maxItems` items. */
function shrink(
	v: unknown,
	maxText: number,
	maxItems: number,
	cuts: Cuts,
): unknown {
	if (typeof v === "string") {
		if (v.length <= maxText) return v;
		cuts.texts += 1;
		return v.slice(0, maxText) + CUT_MARK;
	}
	if (Array.isArray(v)) {
		const kept = v
			.slice(0, maxItems)
			.map((x) => shrink(x, maxText, maxItems, cuts));
		if (v.length > maxItems) {
			cuts.items += v.length - maxItems;
			kept.push(`……另有 ${v.length - maxItems} 条因篇幅没有列出`);
		}
		return kept;
	}
	if (v !== null && typeof v === "object")
		return Object.fromEntries(
			Object.entries(v).map(([k, x]) => [
				k,
				isIdentifier(k, x) ? x : shrink(x, maxText, maxItems, cuts),
			]),
		);
	return v;
}

const DATA_HEAD = "前面步骤的结果（只有它们的结构化结果）：";
const NUMBERS_HEAD =
	"前面步骤 claims 里列出的数字和出处（引用它们或拿来计算时，ref 原样照抄）：";

const fenced = (head: string, json: string) => [
	"",
	head,
	"```json",
	json,
	"```",
];

const size = (lines: readonly string[]) =>
	lines.reduce((n, l) => n + l.length + 1, 0);

/** The numbers each input listed, as many as fit in `budget` characters (each step's in turn). */
function fitNumbers(
	numbers: readonly (readonly [string, readonly NumberUse[]])[],
	budget: number,
): { lines: string[]; left: number } {
	const all = fenced(NUMBERS_HEAD, JSON.stringify(Object.fromEntries(numbers)));
	if (size(all) <= budget) return { lines: all, left: 0 };
	const total = numbers.reduce((n, [, ns]) => n + ns.length, 0);
	const kept = new Map<string, NumberUse[]>(numbers.map(([id]) => [id, []]));
	// The JSON grows by the number plus a comma; the note line is reserved up front.
	let used = size(fenced(NUMBERS_HEAD, "{}")) + 80;
	for (const [id] of numbers) used += JSON.stringify(id).length + 4;
	let n = 0;
	for (let i = 0, more = true; more; i++) {
		more = false;
		for (const [id, ns] of numbers) {
			const x = ns[i];
			if (x === undefined) continue;
			more = true;
			const cost = JSON.stringify(x).length + 1;
			if (used + cost > budget) continue;
			used += cost;
			kept.get(id)?.push(x);
			n += 1;
		}
	}
	const shown = [...kept].filter(([, ns]) => ns.length > 0);
	if (shown.length === 0)
		return {
			lines: [
				"",
				`（前面步骤 claims 里列出的 ${total} 个数字因篇幅都没有列出。）`,
			],
			left: total,
		};
	return {
		lines: [
			...fenced(NUMBERS_HEAD, JSON.stringify(Object.fromEntries(shown))),
			`（篇幅有限，另有 ${total - n} 个数字没有列出；没列出的不要引用。）`,
		],
		left: total - n,
	};
}

export interface FittedInputs {
	/** Prompt lines for the inputs: their data, then their listed numbers. */
	lines: string[];
	/** Whether anything was cut or left out to fit. */
	trimmed: boolean;
}

/**
 * The prompt lines that give a step its inputs' data and listed numbers,
 * in at most `budget` characters (counting a newline after each line)
 * when that is possible at all.
 */
export function fitInputs(
	data: Record<string, unknown>,
	numbers: readonly (readonly [string, readonly NumberUse[]])[],
	budget: number,
): FittedInputs {
	const numberLines =
		numbers.length > 0
			? fenced(NUMBERS_HEAD, JSON.stringify(Object.fromEntries(numbers)))
			: [];
	const full = [
		...fenced(DATA_HEAD, JSON.stringify(data, null, 2)),
		...numberLines,
	];
	if (size(full) <= budget) return { lines: full, trimmed: false };

	const nums =
		numbers.length > 0
			? fitNumbers(numbers, Math.max(budget - MIN_DATA, 0))
			: { lines: [], left: 0 };
	const room = budget - size(nums.lines);
	const note = (c: Cuts) => {
		const what = [
			c.texts > 0 ? `${c.texts} 段过长的文字截断了，结尾标「${CUT_MARK}」` : "",
			c.items > 0 ? `过长的列表只列出前几条，共省略 ${c.items} 条` : "",
		].filter(Boolean);
		return what.length > 0
			? [`（篇幅有限：${what.join("；")}。被截掉的部分不要猜，也不要引用。）`]
			: [];
	};
	for (const [maxText, maxItems] of LADDER) {
		const cuts: Cuts = { texts: 0, items: 0 };
		const json = JSON.stringify(shrink(data, maxText, maxItems, cuts));
		const lines = [...fenced(DATA_HEAD, json), ...note(cuts)];
		if (size(lines) <= room)
			return { lines: [...lines, ...nums.lines], trimmed: true };
	}
	return {
		lines: [
			"",
			"（前面步骤的结构化结果太长，没有列出；只能用下面列出的数字和你自己的工具。）",
			...nums.lines,
		],
		trimmed: true,
	};
}
