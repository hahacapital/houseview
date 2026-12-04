import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

/** USD per million tokens, per codex model (codex reports no cost). */
export interface PriceTable {
	[model: string]: {
		input_per_mtok: number;
		cached_input_per_mtok: number;
		output_per_mtok: number;
	};
}

const zPrice = z.strictObject({
	input_per_mtok: z.number().nonnegative(),
	cached_input_per_mtok: z.number().nonnegative(),
	output_per_mtok: z.number().nonnegative(),
});
const zPrices = z.strictObject({
	default_model: z.string().min(1),
	codex: z.record(z.string(), zPrice),
});

export function loadPrices(file: string): {
	default_model: string;
	codex: PriceTable;
} {
	const r = zPrices.safeParse(parseYaml(readFileSync(file, "utf8")));
	if (!r.success) {
		const issues = r.error.issues
			.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
			.join("; ");
		throw new Error(`${file}: ${issues}`);
	}
	return r.data;
}

/** The repository checkout this code runs from (the dir holding pnpm-workspace.yaml). */
export function repoRoot(): string {
	let d = dirname(fileURLToPath(import.meta.url));
	for (;;) {
		if (existsSync(join(d, "pnpm-workspace.yaml"))) return d;
		const up = dirname(d);
		if (up === d) throw new Error("pnpm-workspace.yaml not found above core");
		d = up;
	}
}

/** Price table shipped with the repo (not per evals dir: it describes codex). */
export function defaultPricesFile(): string {
	return join(repoRoot(), "evals", "prices.yaml");
}
