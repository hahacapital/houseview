/** Step data at the size limits of the workflow step schemas (backlog #93). */

/** `n` characters of prose without digits (so the provenance check has nothing to flag). */
export const text = (n: number, s = "很长的说明文字") =>
	s.repeat(Math.ceil(n / s.length)).slice(0, n);

/** macro, stock and news data at their schemas' largest. */
export function bigData() {
	return {
		macro: {
			summary: text(2000),
			factors: Array.from({ length: 10 }, (_, i) => ({
				name: text(100, `因素${"甲乙丙丁戊己庚辛壬癸"[i]}`),
				direction: "negative",
				note: text(500),
			})),
		},
		stock: {
			summary: text(2000),
			symbols: Array.from({ length: 10 }, (_, i) => ({
				symbol: `SYM${"ABCDEFGHIJ"[i]}`,
				summary: text(2000),
			})),
		},
		news: {
			summary: text(2000),
			items: Array.from({ length: 20 }, (_, i) => ({
				title: text(300),
				ref: `news:sec_edgar:big-item-${i}`,
				symbols: Array.from({ length: 10 }, (_, k) => `S${i}X${k}`),
				point: text(500),
			})),
		},
	};
}
