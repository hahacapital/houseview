import type { ProposalPreview } from "@houseview/protocol";

/** Longest diff a preview carries (plan 6 B2). */
export const MAX_DIFF_LINES = 200;
const CONTEXT = 3;
/** Above this many cells the LCS table is skipped and the files shown whole. */
const MAX_LCS_CELLS = 4_000_000;

type Op = { t: " " | "-" | "+"; s: string };

function lineOps(a: string[], b: string[]): Op[] {
	if (a.length * b.length > MAX_LCS_CELLS)
		return [
			...a.map((s) => ({ t: "-" as const, s })),
			...b.map((s) => ({ t: "+" as const, s })),
		];
	const n = a.length;
	const m = b.length;
	// lcs[i][j]: LCS length of a[i..] and b[j..], flattened.
	const w = m + 1;
	const lcs = new Uint32Array((n + 1) * w);
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--)
			lcs[i * w + j] =
				a[i] === b[j]
					? (lcs[(i + 1) * w + j + 1] as number) + 1
					: Math.max(
							lcs[(i + 1) * w + j] as number,
							lcs[i * w + j + 1] as number,
						);
	const ops: Op[] = [];
	let i = 0;
	let j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			ops.push({ t: " ", s: a[i] as string });
			i++;
			j++;
		} else if (
			(lcs[(i + 1) * w + j] as number) >= (lcs[i * w + j + 1] as number)
		)
			ops.push({ t: "-", s: a[i++] as string });
		else ops.push({ t: "+", s: b[j++] as string });
	}
	while (i < n) ops.push({ t: "-", s: a[i++] as string });
	while (j < m) ops.push({ t: "+", s: b[j++] as string });
	return ops;
}

function lines(text: string): string[] {
	if (text === "") return [];
	const l = text.split("\n");
	if (l.at(-1) === "") l.pop();
	return l;
}

/**
 * Unified diff of two texts with 3 lines of context, at most `maxLines`
 * lines (then a Chinese note says how many were cut). "" when equal.
 */
export function unifiedDiff(
	before: string,
	after: string,
	o: { from?: string; to?: string; maxLines?: number } = {},
): string {
	const a = lines(before);
	const b = lines(after);
	const ops = lineOps(a, b);
	if (!ops.some((x) => x.t !== " ")) return "";
	// Hunks: changed ops plus CONTEXT lines around them.
	const keep = new Array<boolean>(ops.length).fill(false);
	ops.forEach((x, k) => {
		if (x.t === " ") return;
		for (let d = -CONTEXT; d <= CONTEXT; d++)
			if (k + d >= 0 && k + d < ops.length) keep[k + d] = true;
	});
	const out = [`--- ${o.from ?? "before"}`, `+++ ${o.to ?? "after"}`];
	let ai = 0;
	let bi = 0;
	let k = 0;
	while (k < ops.length) {
		if (!keep[k]) {
			const t = (ops[k] as Op).t;
			if (t !== "+") ai++;
			if (t !== "-") bi++;
			k++;
			continue;
		}
		const a0 = ai;
		const b0 = bi;
		const body: string[] = [];
		while (k < ops.length && keep[k]) {
			const x = ops[k] as Op;
			body.push(`${x.t}${x.s}`);
			if (x.t !== "+") ai++;
			if (x.t !== "-") bi++;
			k++;
		}
		const aLen = ai - a0;
		const bLen = bi - b0;
		out.push(
			`@@ -${aLen === 0 ? a0 : a0 + 1},${aLen} +${bLen === 0 ? b0 : b0 + 1},${bLen} @@`,
			...body,
		);
	}
	const max = o.maxLines ?? MAX_DIFF_LINES;
	if (out.length <= max) return out.join("\n");
	return [
		...out.slice(0, max),
		`…（另有 ${out.length - max} 行改动没有显示）`,
	].join("\n");
}

/** The first `n` lines of a diff, for config_history. */
export function headLines(text: string, n: number): string {
	const l = text.split("\n");
	return l.length <= n
		? text
		: [...l.slice(0, n), `…（另有 ${l.length - n} 行）`].join("\n");
}

/** The Chinese summary an agent relays as is. */
export function summaryText(
	p: Omit<ProposalPreview, "summary">,
	o: {
		action: string;
		zoneNote?: string;
		perRunNote?: string;
		ttlMin: number;
	},
): string {
	const out: string[] = [o.action];
	if (p.next_runs.length > 0) {
		const first = p.next_runs[0];
		out.push(
			`运行时间：${first?.describe}（${o.zoneNote ?? first?.zone}）；接下来 ${p.next_runs.length} 次：${p.next_runs.map((r) => r.local).join("、")}`,
		);
	}
	if (p.cost.monthly_usd !== "0.00" || p.cost.total_monthly_usd !== "0.00") {
		const basis = p.cost.basis === "history" ? "按最近的实际花费" : "按默认值";
		out.push(
			`预计每月 $${p.cost.monthly_usd}（${p.cost.label}，${basis}${o.perRunNote ? `，${o.perRunNote}` : ""}）；改完后所有后台运行合计每月约 $${p.cost.total_monthly_usd}`,
		);
	}
	if (p.uses_quota) out.push("会在后台用你的额度。");
	for (const l of p.loosens) out.push(`⚠ 放宽：${l}`);
	if (p.test.status !== "skipped")
		out.push(
			`试连：${p.test.status === "ok" ? "通过" : "没通过"}，${p.test.detail}`,
		);
	for (const w of p.warnings) out.push(`注意：${w}`);
	out.push(`你确认后才会生效（${o.ttlMin} 分钟内有效）。`);
	return out.join("\n");
}
