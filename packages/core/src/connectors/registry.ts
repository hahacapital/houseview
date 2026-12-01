import type { SeriesMeta } from "@houseview/protocol";
import { MissingSecret, type SecretProvider } from "../secrets.js";
import type { Clock } from "../time.js";
import type { Connector } from "./base.js";
import { FredAlfred } from "./macro/fred.js";
import { CoinbaseDaily } from "./market/coinbase.js";
import { YahooDaily } from "./market/yahoo.js";
import type { ScenarioScript } from "./mock-snaptrade/script.js";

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

const CRYPTO_KINDS = new Set(["crypto"]);

/** Symbols the scenario trades or holds, split into equities and crypto. */
function scriptSymbols(script: ScenarioScript): {
	equities: string[];
	crypto: string[];
} {
	const equities = new Set<string>();
	const crypto = new Set<string>();
	for (const a of script.accounts) {
		const syms = [...a.universe, ...a.initialPositions.map((p) => p.symbol)];
		for (const s of syms) {
			const kind =
				script.kinds?.[s] ??
				a.initialPositions.find((p) => p.symbol === s)?.kind;
			const isCrypto = kind ? CRYPTO_KINDS.has(kind) : a.assetKind === "crypto";
			(isCrypto ? crypto : equities).add(s);
		}
	}
	return { equities: [...equities].sort(), crypto: [...crypto].sort() };
}

export function defaultConnectors(
	script: ScenarioScript,
	secrets: SecretProvider,
	now: Clock,
): Connector[] {
	const { equities, crypto } = scriptSymbols(script);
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
		secrets.get("fred", "registry");
		out.push(
			new FredAlfred(
				DEFAULT_MACRO.map((m) => m.id),
				secrets,
			),
		);
	} catch (e) {
		if (!(e instanceof MissingSecret)) throw e;
		process.stderr.write(
			"warning: FRED_API_KEY not set; skipping FRED macro series\n",
		);
	}
	return out;
}
