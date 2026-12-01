import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv } from "ajv";
import formatsModule from "ajv-formats";
import { parse } from "yaml";

// CJS/ESM interop: under NodeNext the default import is the module namespace.
const addFormats = (formatsModule as unknown as { default: (a: Ajv) => Ajv })
	.default;

type Json = Record<string, unknown>;
const isObj = (x: unknown): x is Json =>
	typeof x === "object" && x !== null && !Array.isArray(x);

const SPEC_PATH = join(
	dirname(fileURLToPath(import.meta.url)),
	"../fixtures/snaptrade-api-d3236933aaa0.yaml",
);

export function loadSpec(): Json {
	return parse(readFileSync(SPEC_PATH, "utf8")) as Json;
}

/** Pure OpenAPI 3.0 -> JSON Schema transform (nullable, discriminator, example). */
export function transformSchema(schema: unknown): unknown {
	if (!isObj(schema)) return schema;
	const out: Json = { ...schema };
	if (isObj(out.properties)) {
		out.properties = Object.fromEntries(
			Object.entries(out.properties).map(([k, v]) => [k, transformSchema(v)]),
		);
	}
	for (const key of ["items", "additionalProperties", "not"]) {
		if (isObj(out[key])) out[key] = transformSchema(out[key]);
	}
	for (const key of ["allOf", "anyOf", "oneOf"]) {
		const v = out[key];
		if (Array.isArray(v)) out[key] = v.map(transformSchema);
	}
	delete out.example;

	const disc = out.discriminator;
	if (isObj(disc) && isObj(disc.mapping) && Array.isArray(out.oneOf)) {
		const prop = String(disc.propertyName);
		const keys = Object.keys(disc.mapping);
		delete out.oneOf;
		out.required = [prop];
		out.properties = {
			...(isObj(out.properties) ? out.properties : {}),
			[prop]: { enum: keys },
		};
		const chain = keys.map((k) => ({
			if: { properties: { [prop]: { const: k } } },
			// biome-ignore lint/suspicious/noThenProperty: JSON Schema keyword
			then: { $ref: (disc.mapping as Json)[k] },
		}));
		out.allOf = [...(Array.isArray(out.allOf) ? out.allOf : []), ...chain];
	}
	delete out.discriminator;

	if (out.nullable === true) {
		delete out.nullable;
		return { anyOf: [{ type: "null" }, out] };
	}
	delete out.nullable;
	return out;
}

let ajv: Ajv | undefined;
function getAjv(): Ajv {
	if (ajv) return ajv;
	const spec = loadSpec();
	const schemas = (spec.components as Json).schemas as Json;
	const transformed = Object.fromEntries(
		Object.entries(schemas).map(([k, v]) => [k, transformSchema(v)]),
	);
	const a = new Ajv({ strict: false, allErrors: true });
	addFormats(a);
	a.addSchema({ components: { schemas: transformed } }, "spec");
	ajv = a;
	return a;
}

/** Throws if `instance` does not satisfy `components.schemas[schemaName]`. A trailing `[]` validates each element. */
export function validate(schemaName: string, instance: unknown): void {
	const isList = schemaName.endsWith("[]");
	const name = isList ? schemaName.slice(0, -2) : schemaName;
	const a = getAjv();
	const check = a.getSchema(`spec#/components/schemas/${name}`);
	if (!check) throw new Error(`unknown SnapTrade schema: ${name}`);
	const items = isList ? (instance as unknown[]) : [instance];
	if (isList && !Array.isArray(instance))
		throw new Error(`${name}[]: expected array`);
	items.forEach((item, i) => {
		if (!check(item)) {
			const where = isList ? `${name}[${i}]` : name;
			throw new Error(`${where} invalid: ${a.errorsText(check.errors)}`);
		}
	});
}
