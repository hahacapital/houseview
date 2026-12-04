import { RUN_OUTPUT_SCHEMAS } from "@houseview/protocol";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { dropNulls, strictOutputSchema } from "../src/runner/strict-schema.js";

type Node = Record<string, unknown>;

/** Every schema object node with `properties`, at any depth. */
function objects(node: unknown, out: Node[] = []): Node[] {
	if (Array.isArray(node)) for (const x of node) objects(x, out);
	else if (typeof node === "object" && node !== null) {
		const n = node as Node;
		if (n.properties) out.push(n);
		for (const v of Object.values(n)) objects(v, out);
	}
	return out;
}

const strict = (k: keyof typeof RUN_OUTPUT_SCHEMAS) =>
	strictOutputSchema(
		z.toJSONSchema(RUN_OUTPUT_SCHEMAS[k], { io: "output" }),
	) as Node;

describe("codex strict output schema", () => {
	test("every object lists all its properties as required and is closed", () => {
		for (const k of Object.keys(RUN_OUTPUT_SCHEMAS) as Array<
			keyof typeof RUN_OUTPUT_SCHEMAS
		>) {
			const nodes = objects(strict(k));
			expect(nodes.length, k).toBeGreaterThan(0);
			for (const n of nodes) {
				expect(n.required, k).toEqual(Object.keys(n.properties as Node));
				expect(n.additionalProperties, k).toBe(false);
			}
			expect(JSON.stringify(strict(k))).not.toMatch(/"m(in|ax)Length"/);
		}
	});

	test("a brief without the optional note: the model's null validates and zod accepts it after dropNulls", () => {
		const answer = {
			headline: "今天没有大事",
			items: [],
			skipped_alerts_note: null,
		};
		expect(
			new Ajv2020({ strict: false }).validate(strict("brief_output"), answer),
		).toBe(true);
		expect(RUN_OUTPUT_SCHEMAS.brief_output.safeParse(answer).success).toBe(
			false,
		);
		expect(
			RUN_OUTPUT_SCHEMAS.brief_output.safeParse(dropNulls(answer)).success,
		).toBe(true);
	});

	test("a needs_input step answer with the other fields null parses after dropNulls", () => {
		const answer = {
			status: "needs_input",
			data: null,
			claims: null,
			questions: [{ id: "q1", text: "哪个事件？", why: "没写" }],
			reason: null,
		};
		expect(
			new Ajv2020({ strict: false }).validate(strict("macro_step"), answer),
		).toBe(true);
		expect(
			RUN_OUTPUT_SCHEMAS.macro_step.safeParse(dropNulls(answer)).success,
		).toBe(true);
	});
});
