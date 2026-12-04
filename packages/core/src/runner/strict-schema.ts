/**
 * codex sends --output-schema to OpenAI's strict structured outputs, which reject a schema
 * unless every object lists all of its properties in `required` and is closed
 * (selfcheck --live, 2026-12-04: "'required' is required to be supplied and to be an array
 * including every key in properties"). zod's optional fields become nullable there, and
 * `dropNulls` turns the model's nulls back into absent fields before zod checks the output.
 *
 * String length limits are left to zod: strict mode does not support every keyword, and the
 * runner validates the output against the zod schema anyway.
 */
const DROPPED = new Set(["minLength", "maxLength"]);

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);

export function strictOutputSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(strictOutputSchema);
	if (!isObj(schema)) return schema;
	const out: Json = {};
	for (const [k, v] of Object.entries(schema)) {
		if (DROPPED.has(k)) continue;
		if (k === "properties" && isObj(v)) {
			const props: Json = {};
			for (const [name, p] of Object.entries(v))
				props[name] = strictOutputSchema(p);
			out[k] = props;
		} else out[k] = strictOutputSchema(v);
	}
	if (isObj(out.properties)) {
		const props = out.properties;
		const required = new Set(
			Array.isArray(schema.required) ? (schema.required as string[]) : [],
		);
		for (const name of Object.keys(props))
			if (!required.has(name))
				props[name] = { anyOf: [props[name], { type: "null" }] };
		out.required = Object.keys(props);
		out.additionalProperties = false;
	}
	return out;
}

/** Removes object members whose value is null, at every depth (see strictOutputSchema). */
export function dropNulls(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(dropNulls);
	if (!isObj(value)) return value;
	const out: Json = {};
	for (const [k, v] of Object.entries(value))
		if (v !== null) out[k] = dropNulls(v);
	return out;
}
