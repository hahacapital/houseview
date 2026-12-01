import { expect, test } from "vitest";
import { choice, rngFor } from "../src/rng.js";

test("rngFor is deterministic and key-sensitive", () => {
	expect(rngFor("a")()).toBe(rngFor("a")());
	expect(rngFor("a")()).not.toBe(rngFor("b")());
});

test("rngFor values in [0,1) and sequence is stable", () => {
	const r = rngFor("seq");
	const xs = [r(), r(), r()];
	for (const x of xs) {
		expect(x).toBeGreaterThanOrEqual(0);
		expect(x).toBeLessThan(1);
	}
	const r2 = rngFor("seq");
	expect([r2(), r2(), r2()]).toEqual(xs);
});

test("choice picks an element", () => {
	expect(choice(rngFor("c"), ["x", "y", "z"])).toMatch(/^[xyz]$/);
});

test("rngFor output is pinned (seed = first 4 bytes of sha256('a') = 0xca978112)", () => {
	expect(rngFor("a")()).toBe(0.02747359243221581);
});
