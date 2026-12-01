import { describe, expect, it } from "vitest";
import { isSubset, makeRef, parseRef, type RefParts } from "../src/index.js";

const cases: RefParts[] = [
	{
		kind: "series",
		seriesId: "A:B@C",
		obsDate: "2026-01-02",
		vintage: "2026-01-03T00:00:00Z",
		asOf: "2026-02-01T00:00:00Z",
	},
	{
		kind: "pos",
		accountId: "a:1",
		stateDate: "2026-01-02",
		symbol: "BRK@B",
		field: "units",
	},
	{
		kind: "pos",
		accountId: "a",
		stateDate: "2026-01-02",
		symbol: "X",
		field: "costBasis",
	},
	{ kind: "cash", accountId: "a/b", stateDate: "2026-01-02" },
	{
		kind: "pf",
		asOf: "2026-01-02T00:00:00Z",
		symbol: null,
		field: "totalValue",
	},
	{ kind: "pf", asOf: "2026-01-02T00:00:00Z", symbol: "A:B", field: "weight" },
	{
		kind: "chg",
		from: "2026-01-01",
		to: "2026-01-02",
		symbol: "X",
		field: "unitsDelta",
	},
	{ kind: "txn", accountId: "a", transactionId: "x/y:z", field: "fee" },
	{
		kind: "rec",
		checkedAt: "2026-01-02T00:00:00Z",
		index: 3,
		issue: 2,
		field: "delta",
	},
	{
		kind: "cal",
		eventId: "e:1@2",
		field: "epsForecast",
		asOf: "2026-01-02T00:00:00Z",
	},
	{ kind: "news", newsId: "n:1/2" },
	{ kind: "bt", runId: "0123456789abcdef", pointer: "/result/metrics/sharpe" },
	{ kind: "bt", runId: "0123456789abcdef", pointer: "/a~1b/~0c:d" },
];

describe("refs", () => {
	it.each(cases)("round-trips %o", (p) => {
		expect(parseRef(makeRef(p))).toEqual(p);
	});
	it("encodes series as documented", () => {
		expect(
			makeRef({
				kind: "series",
				seriesId: "S",
				obsDate: "2026-01-02",
				vintage: "V",
				asOf: "T",
			}),
		).toBe("series:S:2026-01-02:V@T");
	});
	it("makeRef rejects empty pf symbol and bad rec index", () => {
		expect(() =>
			makeRef({ kind: "pf", asOf: "t", symbol: "", field: "cash" }),
		).toThrow();
		for (const bad of [-1, 1.5, Number.NaN]) {
			expect(() =>
				makeRef({
					kind: "rec",
					checkedAt: "t",
					index: bad,
					issue: 0,
					field: "delta",
				}),
			).toThrow();
			expect(() =>
				makeRef({
					kind: "rec",
					checkedAt: "t",
					index: 0,
					issue: bad,
					field: "delta",
				}),
			).toThrow();
		}
	});
	it("encodes bt as documented and validates the run id", () => {
		expect(
			makeRef({ kind: "bt", runId: "0123456789abcdef", pointer: "/result/x" }),
		).toBe("bt:0123456789abcdef:%2Fresult%2Fx");
		for (const runId of ["../../etc/passwd", "0123456789ABCDEF", "abc", ""])
			expect(() => makeRef({ kind: "bt", runId, pointer: "/x" })).toThrow();
		expect(() =>
			makeRef({ kind: "bt", runId: "0123456789abcdef", pointer: "x" }),
		).toThrow();
		expect(() => parseRef("bt:..%2F..%2Fx:%2Fresult")).toThrow();
		expect(() => parseRef("bt:0123456789abcdeg:%2Fresult")).toThrow();
		expect(() => parseRef("bt:0123456789abcdef:result")).toThrow();
		expect(() => parseRef("bt:0123456789abcdef")).toThrow();
	});
	it("rejects garbage", () => {
		expect(() => parseRef("bogus")).toThrow();
		expect(() => parseRef("pos:a:b")).toThrow();
		expect(() => parseRef("pos:a:2026-01-02:X:nope")).toThrow();
		expect(() => parseRef("rec:t:notint:0:delta")).toThrow();
		expect(() => parseRef("rec:t:0:x:delta")).toThrow();
		expect(() => parseRef("rec:t:0:delta")).toThrow();
	});
});

describe("isSubset", () => {
	it("works", () => {
		expect(isSubset(["news"], ["news", "series"])).toBe(true);
		expect(isSubset(["kb" as never], ["news"])).toBe(false);
		expect(isSubset([], [])).toBe(true);
	});
});
