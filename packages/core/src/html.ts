/**
 * Removes HTML that looks like real markup and collapses whitespace.
 * Only `<` followed by `/`, `!` or a letter starts a tag (up to the next `>`,
 * or the end of the text), plus whole <script>/<style> blocks, so plain-text
 * comparisons such as "Revenue < $5B but margin > 10%" keep their meaning.
 */
export function stripTags(s: string): string {
	return s
		.replace(/<(script|style)\b[^>]*>[\s\S]*?(<\/\1\s*>|$)/gi, " ")
		.replace(/<[/!a-zA-Z][^>]*>/g, " ")
		.replace(/<[/!a-zA-Z][^>]*$/, " ")
		.replace(/\s+/g, " ")
		.trim();
}
