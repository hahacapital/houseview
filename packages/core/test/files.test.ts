import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zDecimal } from "@houseview/protocol/decimal";
import { Decimal } from "decimal.js";
import { expect, test } from "vitest";
import { z } from "zod";
import { ensureLayout, houseviewHome } from "../src/paths.js";
import { appendJsonl, atomicWriteText, readJsonl } from "../src/store/files.js";

const tmp = () => mkdtempSync(join(tmpdir(), "hv-"));

test("decimal roundtrip exact", () => {
	const p = join(tmp(), "d.jsonl");
	appendJsonl(p, [{ u: new Decimal("0.00012345"), v: new Decimal("12.3456") }]);
	const r = z.object({ u: zDecimal, v: zDecimal }).parse(readJsonl(p)[0]);
	expect(r.u.equals("0.00012345")).toBe(true);
	expect(readJsonl(p)[0]).toEqual({ u: "0.00012345", v: "12.3456" });
});

test("zDecimal rejects numbers", () => {
	expect(() => zDecimal.parse(1.5)).toThrow();
	expect(() => zDecimal.parse("1e5")).toThrow();
});

test("appendJsonl appends and returns count; readJsonl missing -> []", () => {
	const p = join(tmp(), "a.jsonl");
	expect(readJsonl(p)).toEqual([]);
	expect(appendJsonl(p, [{ a: 1 }, { a: 2 }])).toBe(2);
	expect(appendJsonl(p, [{ a: 3 }])).toBe(1);
	expect(readJsonl(p)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
});

test("atomic write replaces, leaves no temp", () => {
	const dir = tmp();
	const p = join(dir, "f.txt");
	atomicWriteText(p, "one");
	atomicWriteText(p, "two");
	expect(readFileSync(p, "utf8")).toBe("two");
	expect(readdirSync(dir)).toEqual(["f.txt"]);
});

test("ensureLayout", () => {
	const home = join(tmp(), "home");
	ensureLayout(home);
	ensureLayout(home);
	for (const d of [
		"config",
		"vault",
		"ledger/positions",
		"series/connectors",
		"kb/user",
		"kb/official",
		"conclusions",
		"runs",
		"run",
		"logs",
		"mock",
	]) {
		expect(readdirSync(join(home, d))).toBeDefined();
	}
});

test("houseviewHome honours HOUSEVIEW_HOME", () => {
	const old = process.env.HOUSEVIEW_HOME;
	process.env.HOUSEVIEW_HOME = "/tmp/hvx";
	expect(houseviewHome()).toBe("/tmp/hvx");
	delete process.env.HOUSEVIEW_HOME;
	expect(houseviewHome()).toMatch(/\.houseview$/);
	if (old !== undefined) process.env.HOUSEVIEW_HOME = old;
});

test("stringify writes plain notation for exponent-prone Decimals", () => {
	const p = join(tmp(), "e.jsonl");
	const tiny = new Decimal("0.00000001");
	const huge = new Decimal("1000000000000000000000");
	appendJsonl(p, [{ u: tiny, v: huge, n: { w: [tiny] } }]);
	expect(readJsonl(p)[0]).toEqual({
		u: "0.00000001",
		v: "1000000000000000000000",
		n: { w: ["0.00000001"] },
	});
	const r = z.object({ u: zDecimal, v: zDecimal }).parse(readJsonl(p)[0]);
	expect(r.u.equals(tiny)).toBe(true);
	expect(r.v.equals(huge)).toBe(true);
});
