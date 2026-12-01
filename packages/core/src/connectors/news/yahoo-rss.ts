import { createHash } from "node:crypto";
import type { IsoDate, NewsItem, UtcString } from "@houseview/protocol";
import { XMLParser } from "fast-xml-parser";
import { DateTime } from "luxon";
import { stripTags } from "../../html.js";
import { isoUtc } from "../../time.js";
import type { TestResult } from "../base.js";
import { PartialFetchError } from "../base.js";
import type { EventConnector } from "../events.js";
import { getText } from "../http.js";

interface Row {
	symbol: string;
	guid: string;
	title: string;
	description: string;
	link: string;
	publishedAt: UtcString;
}

const parser = new XMLParser({ processEntities: true, parseTagValue: false });

/** Longest guid used verbatim in an id; longer ones are hashed. */
export const MAX_GUID = 200;

export function newsId(guid: string): string {
	if (guid.length <= MAX_GUID) return `yahoo:${guid}`;
	const h = createHash("sha256").update(guid).digest("hex").slice(0, 16);
	return `yahoo:sha256:${h}`;
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

export class YahooRssNews implements EventConnector {
	readonly id = "yahoo_rss";
	readonly kind = "news" as const;

	private readonly crypto: Set<string>;

	constructor(
		private readonly symbols: string[],
		cryptoSymbols: string[] = [],
	) {
		this.crypto = new Set(cryptoSymbols);
	}

	private feedSymbol(s: string): string {
		return this.crypto.has(s) ? `${s}-USD` : s;
	}

	async fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]> {
		const out: Row[] = [];
		const failed: string[] = [];
		for (const sym of this.symbols) {
			const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(this.feedSymbol(sym))}&region=US&lang=en-US`;
			try {
				for (const r of this.parse(await getText(url), sym)) {
					const d = r.publishedAt.slice(0, 10);
					if (d < since || (until !== undefined && d > until)) continue;
					out.push(r);
				}
			} catch (e) {
				failed.push(`${sym}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (failed.length > 0) {
			throw new PartialFetchError(
				`yahoo rss failed for ${failed.join("; ")}`,
				out,
			);
		}
		return out;
	}

	private parse(xml: string, symbol: string): Row[] {
		const doc = parser.parse(xml) as {
			rss?: { channel?: { item?: unknown } };
		};
		if (!doc.rss?.channel) throw new Error("response is not an RSS feed");
		const raw = doc.rss.channel.item;
		const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
		const rows: Row[] = [];
		for (const it of items as Record<string, unknown>[]) {
			const guid = text(
				typeof it.guid === "object" && it.guid !== null
					? (it.guid as Record<string, unknown>)["#text"]
					: it.guid,
			);
			const pub = DateTime.fromRFC2822(text(it.pubDate), { zone: "utc" });
			if (!guid || !pub.isValid) continue;
			rows.push({
				symbol,
				guid,
				title: text(it.title),
				description: text(it.description),
				link: text(it.link),
				publishedAt: isoUtc(pub),
			});
		}
		return rows;
	}

	normalize(rows: unknown[], fetchedAt: UtcString) {
		const byId = new Map<string, NewsItem>();
		for (const r of rows as Row[]) {
			const id = newsId(r.guid);
			const prev = byId.get(id);
			if (prev) {
				if (!prev.symbols.includes(r.symbol)) prev.symbols.push(r.symbol);
				continue;
			}
			byId.set(id, {
				id,
				source: "yahoo_rss",
				symbols: [r.symbol],
				title: stripTags(r.title),
				summary: stripTags(r.description),
				url: r.link,
				publishedAt: r.publishedAt,
				availableAt: r.publishedAt < fetchedAt ? r.publishedAt : fetchedAt,
				fetchedAt,
			});
		}
		const news = [...byId.values()];
		for (const n of news) n.symbols.sort();
		return { news, calendar: [] };
	}

	async test(): Promise<TestResult> {
		const sym = this.symbols[0];
		if (!sym) return { ok: false, detail: "no symbols configured" };
		try {
			const rows = await this.fetch("1970-01-01");
			return { ok: rows.length > 0, detail: `${rows.length} rows` };
		} catch (e) {
			return { ok: false, detail: e instanceof Error ? e.message : String(e) };
		}
	}
}
