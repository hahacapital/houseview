import type { PushMessage } from "./channel.js";

/** Telegram's per-message text limit. Measured on the HTML, which is conservative. */
export const TG_MAX = 4096;
export const RESENT_MARKER = "↻ 重发（可能重复）";
const TITLE_MAX = 256;

export function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Renders a push as Telegram HTML, split into messages of at most `max`
 * characters. Title and body are plain text and fully escaped, so the only tags
 * in the output are the ones generated here (`<b>` title, `<i>` marker).
 * Splits on paragraphs, then lines, then hard-cuts between characters. The
 * marker and title go on the first message only.
 */
export function renderTelegram(
	m: Pick<PushMessage, "title" | "body" | "marker">,
	max = TG_MAX,
): string[] {
	const head: string[] = [];
	if (m.marker === "resent") head.push(`<i>${RESENT_MARKER}</i>`);
	const title = Array.from(m.title.trim()).slice(0, TITLE_MAX).join("");
	if (title) head.push(`<b>${escapeHtml(title)}</b>`);

	// Escaped units plus the separator that joins each to the previous one
	// when both land in the same message.
	const atoms: { sep: string; html: string }[] = [];
	if (head.length) atoms.push({ sep: "", html: head.join("\n") });
	for (const para of m.body.split(/\n{2,}/)) {
		if (para.trim() === "") continue;
		const lines = escapeHtml(para).length <= max ? [para] : para.split("\n");
		lines.forEach((line, li) => {
			hardCut(line, max).forEach((html, k) => {
				const sep = k > 0 ? "" : li > 0 ? "\n" : "\n\n";
				atoms.push({ sep, html });
			});
		});
	}

	const out: string[] = [];
	let cur = "";
	for (const a of atoms) {
		if (cur === "") cur = a.html;
		else if (cur.length + a.sep.length + a.html.length <= max)
			cur += a.sep + a.html;
		else {
			out.push(cur);
			cur = a.html;
		}
	}
	if (cur !== "") out.push(cur);
	return out;
}

/** Escaped pieces of at most `max` characters; never splits an entity or a code point. */
function hardCut(text: string, max: number): string[] {
	const html = escapeHtml(text);
	if (html.length <= max) return [html];
	const out: string[] = [];
	let cur = "";
	for (const ch of text) {
		const e = escapeHtml(ch);
		if (cur.length + e.length > max) {
			out.push(cur);
			cur = "";
		}
		cur += e;
	}
	if (cur !== "") out.push(cur);
	return out;
}
