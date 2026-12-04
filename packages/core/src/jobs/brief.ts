import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type BriefOutput,
	type Claim,
	type ProvenanceFailure,
	type RunProvenance,
	zBriefOutput,
} from "@houseview/protocol";
import type { DaemonServices } from "../daemon/services.js";
import { type CheckResult, checkClaims } from "../provenance/check.js";
import type { PushMessage } from "../push/channel.js";
import { outputFile, runDir, setRunProvenance } from "../runner/meta.js";
import type { EventHit } from "../scheduler/events.js";
import { pushSink } from "../scheduler/push.js";
import type { Job } from "../state/store.js";
import type { ToolContext } from "../tools/context.js";

/** Job kinds whose output is checked, rewritten once and pushed (plan 6 H2). */
export const CHECKED_KINDS: ReadonlySet<string> = new Set([
	"brief",
	"event_wake",
]);

/** What the provenance check made of one output. */
export interface Verdict {
	ok: boolean;
	/** Listed numbers checked. */
	checked: number;
	failures: ProvenanceFailure[];
}

const STATUS_LABEL: Record<string, string> = {
	missing_ref: "没有出处",
	ref_not_found: "出处查不到",
	mismatch: "和出处的值对不上",
	bad_formula: "公式不能计算",
	news_text_missing: "新闻里没有这个数字",
	unpinned_ref: "出处是会漂移的旧格式",
	check_error: "核对出错",
};

const itemLabel = (out: BriefOutput, i: number) =>
	i < 0 ? "headline" : `第 ${i + 1} 条「${out.items[i]?.title ?? ""}」`;

export function failure(
	where: string,
	r: CheckResult | { status: string; detail: string; got?: string },
): ProvenanceFailure {
	return {
		where,
		status: r.status,
		...(r.got !== undefined ? { value: r.got } : {}),
		...("expected" in r && r.expected !== undefined
			? { expected: r.expected }
			: {}),
		detail: r.detail ?? STATUS_LABEL[r.status] ?? r.status,
	};
}

/** A text the user sees, checked for numbers no claim lists. */
export interface ShownText {
	/** Where the text is, for a failure. */
	where: string;
	/**
	 * The same uncited number counts once per key: a brief's item (its
	 * claims' texts, title and body), a workflow step.
	 */
	key: string;
	text: string;
	/** The claims whose listed numbers may cite this text's numbers. */
	cover: readonly Claim[];
}

/**
 * The provenance check of checked output (plan 6 H2; "推送正文的数字也要过
 * 出处核对"): every number listed in `claims` is recomputed (checkClaims),
 * every number in a claim's text must be listed in it, and every number in
 * a shown text must be listed in one of its `cover` claims (scanNumbers'
 * rules: dates, years, times, quarters, labels and small plain integers are
 * not numbers to cite). `claimAt` names claim i's place and key. Never
 * throws: a checker error is itself a failure, so nothing goes out marked
 * as verified by mistake.
 */
export function checkWithTexts(
	ctx: ToolContext,
	claims: readonly Claim[],
	claimAt: (claimIndex: number) => { where: string; key: string },
	shown: readonly ShownText[],
): Verdict {
	const values = (cs: readonly Claim[]) =>
		cs.flatMap((c) => c.numbers.map((n) => ({ value: n.value })));
	// Only the shown texts' uncited numbers are kept: their listed ones are checked above.
	const asClaims: Claim[] = shown.map((s) => ({
		text: s.text,
		numbers: values(s.cover),
	}));
	const failures: ProvenanceFailure[] = [];
	const uncited = new Set<string>();
	let checked = 0;
	try {
		for (const r of checkClaims(ctx, claims).results) {
			const at = claimAt(r.claimIndex);
			if (r.numberIndex !== null) checked += 1;
			if (r.status === "ok") continue;
			if (r.numberIndex === null) uncited.add(`${at.key}|${r.got}`);
			failures.push(failure(at.where, r));
		}
		for (const r of checkClaims(ctx, asClaims).results) {
			if (r.numberIndex !== null || r.status === "ok") continue;
			const s = shown[r.claimIndex] as ShownText;
			const k = `${s.key}|${r.got}`;
			if (uncited.has(k)) continue;
			uncited.add(k);
			failures.push(failure(s.where, r));
		}
	} catch (e) {
		failures.push(
			failure("核对", {
				status: "check_error",
				detail: `核对出错：${(e as Error).message}`.slice(0, 500),
			}),
		);
	}
	return { ok: failures.length === 0, checked, failures };
}

/**
 * The provenance check of a brief or event-wake output (checkWithTexts):
 * the items' claims, each item's title and body against its own claims,
 * and the headline against all items' claims.
 */
export function checkBriefOutput(ctx: ToolContext, out: BriefOutput): Verdict {
	const claims: Claim[] = [];
	const owner: number[] = [];
	out.items.forEach((it, i) => {
		for (const c of it.claims) {
			claims.push(c);
			owner.push(i);
		}
	});
	const shown: ShownText[] = out.items.map((it, i) => ({
		where: itemLabel(out, i),
		key: String(i),
		text: `${it.title}\n${it.body}`,
		cover: it.claims,
	}));
	shown.push({
		where: itemLabel(out, -1),
		key: "-1",
		text: out.headline,
		cover: claims,
	});
	return checkWithTexts(
		ctx,
		claims,
		(c) => {
			const i = owner[c] ?? 0;
			return { where: itemLabel(out, i), key: String(i) };
		},
		shown,
	);
}

/** The prompt that resumes the session to fix the numbers that failed. */
export function rewritePrompt(v: Verdict): string {
	// At most 20 lines of at most ~300 characters: well inside zRunSpec's prompt limit.
	const lines = v.failures.slice(0, 20).map((f) => {
		const what = f.value === undefined ? "" : `「${f.value}」`;
		const exp = f.expected === undefined ? "" : `（按出处应为 ${f.expected}）`;
		return `- ${f.where}${what}：${STATUS_LABEL[f.status] ?? f.status}${exp}。${f.detail.slice(0, 200)}`;
	});
	if (v.failures.length > 20)
		lines.push(`- 另有 ${v.failures.length - 20} 处，同样处理。`);
	return [
		"程序核对了你上一次输出里的数字，下面这些没有核上：",
		...lines,
		"",
		"请重写，按同一个 JSON schema 输出完整结果：",
		"- 对不上的数字，用工具重新查，改成工具结果里的值，并给出这次的 ref；",
		"- 没有出处的数字，要么在 claims 里补上 ref（算出来的给 formula 和 inputs），要么从正文里删掉；",
		"- 查不到的就直说查不到，不要编。",
	].join("\n");
}

/** The closing line of a push with unverified numbers (briefs and workflows alike). */
export function unverifiedLine(n: number, rewriteFailed = false): string {
	return `⚠ 有 ${n} 个数字未核实${rewriteFailed ? "（重写没有完成，发的是第一次的结果）" : ""}。`;
}

/** How a push of a checked output is rendered. */
export interface RenderOptions {
	/** Pushes the day before dropped by the daily cap (briefs only, 〔我定〕8). */
	capped?: number;
	/** Numbers not verified; > 0 adds the warning line at the end. */
	unverified?: number;
	/** The rewrite failed, so the first output is the one sent. */
	rewriteFailed?: boolean;
}

/**
 * A checked output as a push: items by importance (5 first, ties in the
 * order given), each as its title and body. The capped note opens a brief;
 * the unverified warning closes it.
 */
export function renderOutput(
	kind: "brief" | "event",
	out: BriefOutput,
	o: RenderOptions = {},
): PushMessage {
	const parts: string[] = [];
	if ((o.capped ?? 0) > 0)
		parts.push(`昨天另有 ${o.capped} 条提醒未推送（超过每日推送上限）。`);
	const items = out.items
		.map((it, i) => ({ it, i }))
		.sort((a, b) => b.it.importance - a.it.importance || a.i - b.i);
	for (const { it } of items)
		parts.push(
			it.body.trim() ? `【${it.title}】\n${it.body.trim()}` : `【${it.title}】`,
		);
	if (items.length === 0)
		parts.push(kind === "brief" ? "今天没有需要关注的内容。" : "");
	if ((o.unverified ?? 0) > 0)
		parts.push(unverifiedLine(o.unverified ?? 0, o.rewriteFailed));
	return {
		kind,
		title: out.headline,
		body: parts.filter((p) => p !== "").join("\n\n"),
	};
}

/** The minimum of D2's PushService the brief reads (absent in some test containers). */
interface CappedCounts {
	localDate(at?: ReturnType<DaemonServices["runtime"]["clock"]>): string;
	cappedOn(date: string): number;
}

/**
 * Plan 6 H2: what happens to the output of a brief or event-wake run.
 * The runner calls `review` on a schema-valid output; a failed check on a
 * job not yet rewritten yields the rewrite prompt, and the runner continues
 * the same session in a new attempt. Otherwise (or after the rewrite) the
 * runner calls `deliver`, which records the check in meta.json and pushes.
 * `deliverEarlier` covers a rewrite that itself failed: the first output
 * still goes out, marked unverified.
 *
 * Workflow steps (part G) do not come through here: the coordinator checks
 * each step's claims and data texts (checkWithTexts) through the runner's
 * StepReview hook.
 */
export class RunReview {
	constructor(private readonly svc: DaemonServices) {}

	handles(job: Job): boolean {
		return CHECKED_KINDS.has(job.kind);
	}

	/** An earlier attempt of the job succeeded: attempt `n` is the rewrite. */
	private isRewrite(job: Job, n: number): boolean {
		return this.svc.state
			.listAttempts(job.id)
			.some((a) => a.n < n && a.status === "succeeded");
	}

	/** Checks attempt `n`'s output; `rewrite` is the prompt for the one rewrite, if due. */
	review(
		job: Job,
		n: number,
		output: unknown,
	): { verdict: Verdict; rewrite: string | null } {
		const out = zBriefOutput.parse(output);
		const verdict = checkBriefOutput(this.svc.ctx, out);
		const rewrite =
			verdict.ok || this.isRewrite(job, n) ? null : rewritePrompt(verdict);
		return { verdict, rewrite };
	}

	/** meta.json while attempt `n`'s output is being rewritten. */
	markRewriting(job: Job, n: number, verdict: Verdict): void {
		setRunProvenance(this.svc.runtime.home, job.id, {
			status: "rewriting",
			attempt: n,
			checked: verdict.checked,
			failures: verdict.failures,
			rewritten: false,
		});
	}

	/** The verdict of the attempt before `n` that was rewritten, recomputed from its output. */
	private first(job: Job, n: number): { n: number; out: BriefOutput } | null {
		const prev = this.svc.state
			.listAttempts(job.id)
			.filter((a) => a.n < n && a.status === "succeeded")
			.at(-1);
		if (prev === undefined) return null;
		try {
			const raw = readFileSync(
				join(runDir(this.svc.runtime.home, job.id), outputFile(prev.n)),
				"utf8",
			);
			return { n: prev.n, out: zBriefOutput.parse(JSON.parse(raw)) };
		} catch {
			return null;
		}
	}

	/** Records the check of attempt `n`'s output and pushes it. */
	deliver(job: Job, n: number, output: unknown, verdict: Verdict): void {
		const out = zBriefOutput.parse(output);
		const first = this.first(job, n);
		const firstFailures = first
			? checkBriefOutput(this.svc.ctx, first.out).failures
			: undefined;
		const p: RunProvenance = {
			status: verdict.ok ? "ok" : "unverified",
			attempt: n,
			checked: verdict.checked,
			failures: verdict.failures,
			rewritten: first !== null,
			...(firstFailures ? { first_failures: firstFailures } : {}),
		};
		setRunProvenance(this.svc.runtime.home, job.id, p);
		this.push(job, out, { unverified: verdict.failures.length });
	}

	/**
	 * Attempt `n` of `job` failed. When it was the rewrite, the first output
	 * goes out instead, marked unverified, and the result is true (no failure
	 * notice then); otherwise false.
	 */
	deliverEarlier(job: Job, n: number, error: string): boolean {
		if (!this.handles(job)) return false;
		const first = this.first(job, n);
		if (first === null) return false;
		const verdict = checkBriefOutput(this.svc.ctx, first.out);
		setRunProvenance(this.svc.runtime.home, job.id, {
			status: verdict.ok ? "ok" : "unverified",
			attempt: first.n,
			checked: verdict.checked,
			failures: verdict.failures,
			rewritten: false,
			rewrite_error: error.slice(0, 500),
		});
		this.push(job, first.out, {
			unverified: verdict.failures.length,
			rewriteFailed: true,
		});
		return true;
	}

	/** Yesterday's capped count, in the push service's zone. */
	private cappedYesterday(): number {
		const p = this.svc.push as Partial<CappedCounts> | undefined;
		if (typeof p?.cappedOn !== "function" || typeof p.localDate !== "function")
			return 0;
		const yesterday = p.localDate(this.svc.runtime.clock().minus({ days: 1 }));
		return p.cappedOn(yesterday);
	}

	private push(job: Job, out: BriefOutput, o: RenderOptions): void {
		const sink = pushSink(this.svc);
		if (job.kind === "brief") {
			const m = renderOutput("brief", out, {
				...o,
				capped: this.cappedYesterday(),
			});
			// 〔我定〕8: a brief never counts toward the daily push cap.
			sink.enqueue(m, `brief:${job.id}`, {
				jobId: job.id,
				countsTowardCap: false,
			});
			return;
		}
		const hit = (job.payload as { event?: EventHit } | null)?.event;
		const m = renderOutput("event", out, o);
		// Keyed by the event, as the scheduler's fixed-format alert is.
		sink.enqueue(m, hit?.key ? `event:${hit.key}` : `event_wake:${job.id}`, {
			jobId: job.id,
			countsTowardCap: true,
		});
	}
}
