type Raw = Record<string, unknown>;

/** A spec-valid SnapTrade `Activity` (BUY of 10 AAPL). */
export function rawActivity(overrides: Raw = {}): Raw {
	return {
		transaction_id: "TXN-20261116-003",
		type: "BUY",
		date: "2026-11-16T00:00:00Z",
		description: "BUY 10 AAPL",
		instrument: {
			kind: "stock",
			id: "11111111-1111-4111-8111-111111111111",
			symbol: "AAPL",
			raw_symbol: "AAPL",
		},
		priced_in: { kind: "cash", code: "USD" },
		amount: "-1500.00",
		price: "150.00",
		units: "10",
		fee: "0",
		fx_rate: null,
		...overrides,
	};
}

/** A spec-valid `AccountPosition`. */
export function rawPosition(overrides: Raw = {}): Raw {
	return {
		instrument: {
			kind: "stock",
			id: "11111111-1111-4111-8111-111111111111",
			symbol: "AAPL",
			raw_symbol: "AAPL",
		},
		units: "10",
		price: "150.00",
		cost_basis: "1400.00",
		currency: "USD",
		...overrides,
	};
}

/** A spec-valid `AllAccountPositionsResponse`. */
export function rawPositionsResponse(
	results: Raw[] = [rawPosition()],
	asOf = "2026-11-17T21:00:00Z",
): Raw {
	return { results, data_freshness: { as_of: asOf } };
}
