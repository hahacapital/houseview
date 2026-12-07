import type { SeriesMeta } from "@houseview/protocol";
import { MissingSecret, type SecretProvider } from "../secrets.js";
import type { Clock } from "../time.js";
import type { Connector } from "./base.js";
import { NasdaqEarnings } from "./calendar/nasdaq.js";
import type { EventConnector } from "./events.js";
import { FredAlfred } from "./macro/fred.js";
import { CoinbaseDaily } from "./market/coinbase.js";
import { YahooDaily } from "./market/yahoo.js";
import { type ScenarioScript, scriptSymbols } from "./mock-snaptrade/script.js";
import { SecEdgarNews } from "./news/sec-edgar.js";
import { YahooRssNews } from "./news/yahoo-rss.js";

export const DEFAULT_MACRO: {
	id: string;
	name: string;
	unit: string;
	freq: SeriesMeta["freq"];
}[] = [
	{
		id: "CPIAUCSL",
		name: "Consumer Price Index for All Urban Consumers: All Items in U.S. City Average",
		unit: "Index 1982-1984=100",
		freq: "M",
	},
	{ id: "UNRATE", name: "Unemployment Rate", unit: "Percent", freq: "M" },
	{
		id: "PAYEMS",
		name: "All Employees, Total Nonfarm",
		unit: "Thousands of Persons",
		freq: "M",
	},
	{
		id: "FEDFUNDS",
		name: "Federal Funds Effective Rate",
		unit: "Percent",
		freq: "M",
	},
	{
		id: "DGS10",
		name: "Market Yield on U.S. Treasury Securities at 10-Year Constant Maturity, Quoted on an Investment Basis",
		unit: "Percent",
		freq: "D",
	},
];

export function defaultConnectors(
	script: ScenarioScript,
	secrets: SecretProvider,
	now: Clock,
	extra?: { symbols?: string[]; fred?: string[] },
): Connector[] {
	const { equities: scripted, crypto } = scriptSymbols(script);
	const equities = [
		...new Set([...scripted, ...(extra?.symbols ?? [])]),
	].sort();
	const out: Connector[] = [];
	if (equities.length > 0) out.push(new YahooDaily(equities, now));
	if (crypto.length > 0) {
		out.push(
			new CoinbaseDaily(
				crypto.map((s) => `${s}-USD`),
				now,
			),
		);
	}
	try {
		secrets.get("fred", "fred"); // same caller as FredAlfred, so a vault grant applies
		out.push(
			new FredAlfred(
				[
					...new Set([
						...DEFAULT_MACRO.map((m) => m.id),
						...(extra?.fred ?? []),
					]),
				],
				secrets,
			),
		);
	} catch (e) {
		if (!(e instanceof MissingSecret)) throw e;
		process.stderr.write(
			'warning: no FRED key (Vault entry "fred" granted to fred, or FRED_API_KEY); skipping FRED macro series\n',
		);
	}
	return out;
}

export function defaultEventConnectors(
	symbols: { equities: string[]; crypto: string[] },
	secrets: SecretProvider,
	_now: Clock,
): EventConnector[] {
	const out: EventConnector[] = [
		new YahooRssNews([...symbols.equities, ...symbols.crypto], symbols.crypto),
	];
	if (symbols.equities.length > 0) {
		out.push(new NasdaqEarnings(symbols.equities));
	}
	try {
		secrets.get("sec_user_agent", "sec-edgar");
		out.push(new SecEdgarNews(symbols.equities, secrets));
	} catch (e) {
		if (!(e instanceof MissingSecret)) throw e;
		process.stderr.write(
			'warning: no SEC user agent (Vault entry "sec_user_agent" granted to sec-edgar, or SEC_USER_AGENT); skipping SEC EDGAR 8-K news\n',
		);
	}
	return out;
}
