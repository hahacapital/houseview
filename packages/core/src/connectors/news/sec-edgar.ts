import type { IsoDate, NewsItem, UtcString } from "@houseview/protocol";
import { DateTime } from "luxon";
import { z } from "zod";
import type { SecretProvider } from "../../secrets.js";
import { isoUtc } from "../../time.js";
import { PartialFetchError, type TestResult } from "../base.js";
import type { EventConnector } from "../events.js";
import { getJson } from "../http.js";

export const ITEM_NAMES: Record<string, string> = {
	"1.01": "Entry into a Material Definitive Agreement",
	"1.02": "Termination of a Material Definitive Agreement",
	"2.01": "Completion of Acquisition or Disposition of Assets",
	"2.02": "Results of Operations and Financial Condition",
	"2.05": "Costs Associated with Exit or Disposal Activities",
	"2.06": "Material Impairments",
	"3.01": "Notice of Delisting or Failure to Satisfy a Continued Listing Rule",
	"4.01": "Changes in Registrant's Certifying Accountant",
	"4.02": "Non-Reliance on Previously Issued Financial Statements",
	"5.02": "Departure of Directors or Certain Officers",
	"5.07": "Submission of Matters to a Vote of Security Holders",
	"7.01": "Regulation FD Disclosure",
	"8.01": "Other Events",
	"9.01": "Financial Statements and Exhibits",
};

const SPACING_MS = 150;

const zTickers = z.record(
	z.string(),
	z.object({ cik_str: z.number(), ticker: z.string() }),
);
const zSubmissions = z.object({
	filings: z.object({
		recent: z.object({
			accessionNumber: z.array(z.string()),
			acceptanceDateTime: z.array(z.string()),
			form: z.array(z.string()),
			items: z.array(z.string()),
			primaryDocument: z.array(z.string()),
		}),
	}),
});

interface Row {
	symbol: string;
	cik: number;
	accession: string;
	form: string;
	publishedAt: UtcString;
	items: string[];
	doc: string;
}

export interface SecOptions {
	sleep?: (ms: number) => Promise<void>;
	nowMs?: () => number;
}

export class SecEdgarNews implements EventConnector {
	readonly id = "sec_edgar";
	readonly kind = "news" as const;
	private tickers: Map<string, number> | undefined;
	private last: number | undefined;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly nowMs: () => number;

	constructor(
		private readonly symbols: string[],
		private readonly secrets: SecretProvider,
		opts: SecOptions = {},
	) {
		this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
		this.nowMs = opts.nowMs ?? Date.now;
	}

	/** GET with the declared User-Agent, at least 150 ms after the previous request. */
	private async get(url: string): Promise<unknown> {
		const ua = this.secrets.get("sec_user_agent", "sec-edgar");
		if (this.last !== undefined) {
			const wait = this.last + SPACING_MS - this.nowMs();
			if (wait > 0) await this.sleep(wait);
		}
		this.last = this.nowMs();
		return getJson(url, { headers: { "user-agent": ua } });
	}

	private async tickerMap(): Promise<Map<string, number>> {
		if (this.tickers) return this.tickers;
		const body = zTickers.parse(
			await this.get("https://www.sec.gov/files/company_tickers.json"),
		);
		const m = new Map<string, number>();
		for (const v of Object.values(body))
			m.set(v.ticker.toUpperCase(), v.cik_str);
		this.tickers = m;
		return m;
	}

	async fetch(since: IsoDate, until?: IsoDate): Promise<unknown[]> {
		const map = await this.tickerMap();
		const out: Row[] = [];
		const failed: string[] = [];
		for (const sym of this.symbols) {
			const cik = map.get(sym.toUpperCase());
			if (cik === undefined) continue; // crypto / ETFs have no CIK
			try {
				const sub = zSubmissions.parse(
					await this.get(
						`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, "0")}.json`,
					),
				);
				const r = sub.filings.recent;
				r.form.forEach((form, i) => {
					if (form !== "8-K" && form !== "8-K/A") return;
					const accession = r.accessionNumber[i];
					const accepted = DateTime.fromISO(r.acceptanceDateTime[i] ?? "", {
						zone: "utc",
					});
					if (!accession || !accepted.isValid) return;
					const publishedAt = isoUtc(accepted);
					const d = publishedAt.slice(0, 10);
					if (d < since || (until !== undefined && d > until)) return;
					out.push({
						symbol: sym,
						cik,
						accession,
						form,
						publishedAt,
						items: (r.items[i] ?? "")
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean),
						doc: r.primaryDocument[i] ?? "",
					});
				});
			} catch (e) {
				failed.push(`${sym}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		if (failed.length > 0) {
			throw new PartialFetchError(
				`sec edgar failed for ${failed.join("; ")}`,
				out,
			);
		}
		return out;
	}

	normalize(rows: unknown[], fetchedAt: UtcString) {
		const news: NewsItem[] = (rows as Row[]).map((r) => ({
			id: `sec:${r.accession}`,
			source: "sec_edgar",
			symbols: [r.symbol],
			title:
				r.items.length > 0
					? `${r.symbol} ${r.form}: ${r.items.map((i) => ITEM_NAMES[i] ?? i).join(", ")}`
					: `${r.symbol} ${r.form}`,
			summary: "",
			url: `https://www.sec.gov/Archives/edgar/data/${r.cik}/${r.accession.replace(/-/g, "")}/${r.doc}`,
			publishedAt: r.publishedAt,
			availableAt: r.publishedAt < fetchedAt ? r.publishedAt : fetchedAt,
			fetchedAt,
		}));
		return { news, calendar: [] };
	}

	async test(): Promise<TestResult> {
		try {
			const rows = await this.fetch(
				DateTime.utc().minus({ days: 365 }).toFormat("yyyy-MM-dd"),
			);
			return { ok: true, detail: `${rows.length} rows` };
		} catch (e) {
			return { ok: false, detail: e instanceof Error ? e.message : String(e) };
		}
	}
}
