import { readFileSync } from "node:fs";
import { Decimal } from "decimal.js";
import { expect, test } from "vitest";
import { parse } from "yaml";
import {
	toAccount,
	toAuthorization,
	toPositions,
	toTransaction,
	unitEffect,
} from "../src/connectors/brokerage/normalize.js";
import {
	rawActivity,
	rawPosition,
	rawPositionsResponse,
} from "./support/raw-snaptrade.js";
import { validate } from "./support/snaptrade-spec.js";

const eff = (type: string, units: string) =>
	unitEffect(toTransaction("acc", rawActivity({ type, units })));

test.each(["5", "-5"])("SELL is negative regardless of raw sign (%s)", (u) => {
	expect(eff("SELL", u).equals(-5)).toBe(true);
});
test.each(["BUY", "REI", "STOCK_DIVIDEND", "EXTERNAL_ASSET_TRANSFER_IN"])(
	"%s is positive",
	(t) => {
		expect(eff(t, "-5").equals(5)).toBe(true);
	},
);
test("transfer out negative, split raw, others zero", () => {
	expect(eff("EXTERNAL_ASSET_TRANSFER_OUT", "5").equals(-5)).toBe(true);
	expect(eff("SPLIT", "3").equals(3)).toBe(true);
	expect(eff("DIVIDEND", "3").isZero()).toBe(true);
});

test("unknown instrument kind becomes other; cash uses code", () => {
	const snap = toPositions(
		"acc",
		rawPositionsResponse([
			rawPosition({
				instrument: {
					kind: "bond",
					id: "11111111-1111-4111-8111-111111111111",
					symbol: "T 4",
					raw_symbol: "T 4",
				},
			}),
			rawPosition({ instrument: { kind: "cash", code: "USD" }, units: null }),
			rawPosition({
				instrument: {
					kind: "etf",
					id: "11111111-1111-4111-8111-111111111111",
					symbol: "VTI",
					raw_symbol: "VTI",
				},
			}),
		]),
		"2026-11-17",
	);
	expect(snap.positions.map((p) => [p.kind, p.symbol])).toEqual([
		["other", "T 4"],
		["cash", "USD"],
		["etf", "VTI"],
	]);
	expect(snap.positions[1]?.units.isZero()).toBe(true);
});

test("positions asOf from data_freshness", () => {
	const snap = toPositions(
		"acc",
		rawPositionsResponse([rawPosition()], "2026-11-17T21:00:00Z"),
		"2026-11-17",
	);
	expect(snap.asOf).toBe("2026-11-17T21:00:00Z");
	expect(snap.stateDate).toBe("2026-11-17");
	expect(snap.positions[0]?.costBasis?.toString()).toBe("1400");
});

test("decimals parsed from strings exactly", () => {
	expect(
		toTransaction("acc", rawActivity({ units: "0.00012345" })).units.toString(),
	).toBe("0.00012345");
	expect(new Decimal(0).equals(0)).toBe(true);
});

test("toTransaction maps date, symbol, currency", () => {
	const t = toTransaction(
		"acc",
		rawActivity({ instrument: null, priced_in: null }),
	);
	expect(t.tradeDate).toBe("2026-11-16");
	expect(t.symbol).toBeNull();
	expect(t.currency).toBe("USD");
});

test("toAuthorization and toAccount", () => {
	expect(
		toAuthorization({
			id: "a1",
			brokerage: { slug: "ALPACA" },
			disabled: true,
			disabled_date: "2026-11-01T10:00:00Z",
		}),
	).toEqual({
		id: "a1",
		brokerage: "ALPACA",
		disabled: true,
		disabledDate: "2026-11-01",
	});
	expect(
		toAccount({
			id: "x",
			brokerage_authorization: "a1",
			name: null,
			number: "123",
			institution_name: "Alpaca",
		}),
	).toEqual({
		id: "x",
		authorizationId: "a1",
		name: "123",
		institution: "Alpaca",
		number: "123",
	});
});

test("pinned spec is OpenAPI 3.0", () => {
	const spec = parse(
		readFileSync(
			new URL("./fixtures/snaptrade-api-d3236933aaa0.yaml", import.meta.url),
			"utf8",
		),
	) as { openapi: string };
	expect(spec.openapi.startsWith("3.0")).toBe(true);
});

test("spec validator rejects missing required", () =>
	expect(() => validate("Activity", { type: "BUY" })).toThrow());
test("spec validator rejects stock instrument with wrong kind", () =>
	expect(() =>
		validate(
			"Activity",
			rawActivity({
				instrument: {
					kind: "banana",
					id: "11111111-1111-4111-8111-111111111111",
					symbol: "A",
					raw_symbol: "A",
				},
			}),
		),
	).toThrow());
test("rawActivity default passes spec", () =>
	validate("Activity", rawActivity({})));
test("raw positions response passes spec; [] validates each element", () => {
	validate("AllAccountPositionsResponse", rawPositionsResponse());
	validate("Activity[]", [rawActivity({}), rawActivity({ type: "SELL" })]);
	expect(() => validate("Activity[]", [rawActivity({}), {}])).toThrow();
});
