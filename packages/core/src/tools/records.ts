import { join } from "node:path";
import type { NumberUse } from "@houseview/protocol";
import { stringify } from "yaml";
import { appendJsonl, atomicCreateText } from "../store/files.js";
import { etDate, isoUtc } from "../time.js";
import { redactJson, redactText } from "../vault/redact.js";
import {
	type HandlerTable,
	TokenEnded,
	type ToolCaller,
	type ToolContext,
	ToolFailed,
} from "./context.js";

/** Where a record goes: the attempt's job, or the interactive bucket. */
interface Origin {
	/** null for the token-less main agent and for tokens bound to no attempt. */
	jobId: string | null;
	attempt: number | null;
}

const SAFE_DIR = /^[A-Za-z0-9_-]{1,100}$/;
/** Suffixes tried before giving up on a free conclusion file name. */
const MAX_SUFFIX = 1000;

/**
 * Runs the synchronous `write` for this caller. A token caller's write runs
 * inside StateStore.whileTokenLive, so the check that its attempt is still
 * running and the write itself happen in one transaction: an attempt ended
 * (timed out, superseded, daemon restarted) after the request was verified
 * still cannot write.
 */
function guarded<T>(
	ctx: ToolContext,
	caller: ToolCaller,
	write: (o: Origin) => T,
): T {
	if (caller.token === undefined) return write({ jobId: null, attempt: null });
	const state = ctx.services?.state;
	if (state === undefined)
		throw new ToolFailed("记录工具只在 Houseview daemon 里可用");
	const r = state.whileTokenLive(caller.token.id, (a) =>
		write({ jobId: a?.jobId ?? null, attempt: a?.n ?? null }),
	);
	if (!r.live) throw new TokenEnded();
	return r.value;
}

/** runs/<job>, or runs/interactive/<ET date> for the main agent. */
function runDir(o: Origin, today: string): string {
	if (o.jobId === null) return join("runs", "interactive", today);
	if (!SAFE_DIR.test(o.jobId))
		throw new ToolFailed("这次运行的 job 编号不能用作目录名");
	return join("runs", o.jobId);
}

/** A redacted slug stays a slug: `[vault:x]` becomes `vault-x`. */
function slugAfterRedact(ctx: ToolContext, slug: string): string {
	const r = redactText(ctx.services ?? {}, slug);
	if (r === slug) return slug;
	return (
		r
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "redacted"
	);
}

/**
 * Writes `content` as `<base>.md`, else `<base>-2.md`, `-3`, ... never
 * replacing a file (atomicCreateText is write-once, so a reader never sees a
 * partial conclusion either). Returns the file name used.
 */
function writeNewFile(dir: string, base: string, content: string): string {
	for (let i = 1; i <= MAX_SUFFIX; i++) {
		const name = i === 1 ? `${base}.md` : `${base}-${i}.md`;
		if (atomicCreateText(join(dir, name), content)) return name;
	}
	throw new ToolFailed(`同名结论已有 ${MAX_SUFFIX} 个，换一个 slug`);
}

/** Every ref a conclusion's numbers rest on, in first-use order. */
function numberRefs(numbers: NumberUse[]): string[] {
	const out = new Set<string>();
	for (const n of numbers) {
		if (n.ref !== undefined) out.add(n.ref);
		for (const i of n.inputs ?? []) out.add(i);
	}
	return [...out];
}

function researchAppend(
	ctx: ToolContext,
	a: { text: string; refs?: string[] },
	caller: ToolCaller,
) {
	const now = ctx.clock();
	const svc = ctx.services ?? {};
	const text = redactText(svc, a.text);
	const refs = redactJson(svc, a.refs ?? []);
	return guarded(ctx, caller, (o) => {
		const path = join(runDir(o, etDate(now)), "research.jsonl");
		appendJsonl(join(ctx.home, path), [
			{ at: isoUtc(now), job_id: o.jobId, attempt: o.attempt, text, refs },
		]);
		return { path };
	});
}

function conclusionRecord(
	ctx: ToolContext,
	a: { slug: string; title: string; body_md: string; numbers: NumberUse[] },
	caller: ToolCaller,
) {
	const now = ctx.clock();
	const svc = ctx.services ?? {};
	const slug = slugAfterRedact(ctx, a.slug);
	const title = redactText(svc, a.title);
	const body = redactText(svc, a.body_md);
	const numbers = redactJson(svc, a.numbers);
	return guarded(ctx, caller, (o) => {
		const head = stringify({
			title,
			job_id: o.jobId,
			attempt: o.attempt,
			created_at: isoUtc(now),
			refs: numberRefs(numbers),
			numbers,
		});
		const content = `---\n${head}---\n\n# ${title.replace(/\s+/g, " ")}\n\n${body.endsWith("\n") ? body : `${body}\n`}`;
		const name = writeNewFile(
			join(ctx.home, "conclusions"),
			`${etDate(now)}-${slug}`,
			content,
		);
		return { path: join("conclusions", name) };
	});
}

/** Handlers for protocol/src/tools/records.ts (plan 6 part F4). */
export const RECORDS_HANDLERS: HandlerTable = {
	research_append: researchAppend,
	conclusion_record: conclusionRecord,
};
