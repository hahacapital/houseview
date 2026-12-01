import type { SeriesMeta } from "@houseview/protocol";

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
