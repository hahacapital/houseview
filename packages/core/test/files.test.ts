import {
	appendFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zDecimal } from "@houseview/protocol/decimal";
import { Decimal } from "decimal.js";
import { afterEach, expect, test, vi } from "vitest";
import { z } from "zod";
import { ensureLayout, houseviewHome } from "../src/paths.js";
import {
	appendJsonl,
	atomicCreateText,
	atomicWriteText,
	readJsonl,
} from "../src/store/files.js";

const tmp = () => mkdtempSync(join(tmpdir(), "hv-"));

afterEach(() => {
	vi.restoreAllMocks();
});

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

test("readJsonl skips a torn (unterminated, unparseable) last line with a warning", () => {
	const p = join(tmp(), "t.jsonl");
	appendJsonl(p, [{ a: 1 }, { a: 2 }]);
	appendFileSync(p, '{"a":3,"b"');
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	expect(readJsonl(p)).toEqual([{ a: 1 }, { a: 2 }]);
	expect(warn).toHaveBeenCalledTimes(1);
	expect(String(warn.mock.calls[0]?.[0])).toContain(p);
});

test("readJsonl keeps an unterminated last line that parses", () => {
	const p = join(tmp(), "u.jsonl");
	writeFileSync(p, '{"a":1}\n{"a":2}');
	expect(readJsonl(p)).toEqual([{ a: 1 }, { a: 2 }]);
});

test("readJsonl throws on a malformed line elsewhere, naming path and line", () => {
	const p = join(tmp(), "m.jsonl");
	writeFileSync(p, '{"a":1}\n{"a":\n{"a":3}\n');
	expect(() => readJsonl(p)).toThrow(new RegExp(`${p}:2`));
	// a terminated last line is corruption, not a torn append
	const q = join(tmp(), "n.jsonl");
	writeFileSync(q, '{"a":1}\n{"a":\n');
	expect(() => readJsonl(q)).toThrow(new RegExp(`${q}:2`));
});

test("appendJsonl drops a torn tail before appending", () => {
	const p = join(tmp(), "t.jsonl");
	appendJsonl(p, [{ a: 1 }]);
	appendFileSync(p, '{"a":2,"b"');
	expect(appendJsonl(p, [{ a: 3 }])).toBe(1);
	expect(readFileSync(p, "utf8")).toBe('{"a":1}\n{"a":3}\n');
	expect(readJsonl(p)).toEqual([{ a: 1 }, { a: 3 }]);
});

test("appendJsonl terminates a complete but unterminated last line", () => {
	const p = join(tmp(), "c.jsonl");
	writeFileSync(p, '{"a":1}\n{"a":2}');
	appendJsonl(p, [{ a: 3 }]);
	expect(readJsonl(p)).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
	const torn = join(tmp(), "only.jsonl");
	writeFileSync(torn, '{"a"');
	appendJsonl(torn, [{ a: 4 }]);
	expect(readFileSync(torn, "utf8")).toBe('{"a":4}\n');
});

test("atomicCreateText writes once and never replaces", () => {
	const d = join(tmp(), "runs");
	const p = join(d, "r.json");
	expect(atomicCreateText(p, "first")).toBe(true);
	expect(atomicCreateText(p, "second")).toBe(false);
	expect(readFileSync(p, "utf8")).toBe("first");
	expect(readdirSync(d)).toEqual(["r.json"]); // no temp files left
});

test("ensureLayout creates runs/backtests", () => {
	const h = tmp();
	ensureLayout(h);
	expect(readdirSync(join(h, "runs"))).toEqual(["backtests"]);
});
