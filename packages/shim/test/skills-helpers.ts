import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_SPECS, zConfigChange, zVaultKind } from "@houseview/protocol";
import { parse } from "yaml";

export const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
export const SKILLS_DIR = join(ROOT, "plugin/skills");

/** Tickers the skills may use in examples (mock scenario plus the eval alt-data ones). */
export const MOCK_TICKERS = [
	"VTI",
	"VXUS",
	"BND",
	"JNJ",
	"PG",
	"KO",
	"XOM",
	"JPM",
	"HD",
	"WMT",
	"BTC",
	"ETH",
	"JBHT",
	"NVDA",
] as const;

export interface Skill {
	dir: string;
	name: string;
	description: string;
	body: string;
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** Every plugin/skills/<dir>/SKILL.md; throws when one has no YAML frontmatter. */
export function readSkills(): Skill[] {
	return readdirSync(SKILLS_DIR)
		.filter((d) => statSync(join(SKILLS_DIR, d)).isDirectory())
		.sort()
		.map((dir) => {
			const text = readFileSync(join(SKILLS_DIR, dir, "SKILL.md"), "utf8");
			const m = FRONTMATTER.exec(text);
			if (m === null) throw new Error(`${dir}/SKILL.md has no frontmatter`);
			const fm = (parse(m[1] as string) ?? {}) as Record<string, unknown>;
			return {
				dir,
				name: typeof fm.name === "string" ? fm.name : "",
				description: typeof fm.description === "string" ? fm.description : "",
				body: m[2] as string,
			};
		});
}

/** Explicit tickers in a skill body: close("X"), open("X"), series("yahoo:X:…"), `asset: X`, and pf/pos/chg refs. */
export function explicitTickers(body: string): string[] {
	const res = [
		/\b(?:close|open)\(\s*["']([^"']+)["']/g,
		/\bseries\(\s*["']yahoo:([^:"']+):/g,
		/\basset:\s*["']?([A-Za-z0-9.^-]+)/g,
		/`(?:pf|chg):[^`:]*(?::[^`:]*)?:([^`:]+):[A-Za-z]+`/g,
		/`pos:[^`:]+:[^`:]+:([^`:]+):[A-Za-z]+`/g,
	];
	const out = new Set<string>();
	for (const re of res)
		for (const m of body.matchAll(re)) out.add(m[1] as string);
	return [...out].sort();
}

const TOOL_NAME =
	/^(portfolio|transactions|reconcile|series|news|calendar|backtest|config|vault|connector|push|spend|runs|research|conclusion)_[a-z_]+$/;

/** config_propose targets that look like tool names (`vault_grant`, `connector_install`, ...). */
export function configTargets(): string[] {
	return zConfigChange.options.flatMap((o) => {
		const t = o.shape.target as { options?: string[]; value?: string };
		return t.options ?? (t.value === undefined ? [] : [t.value]);
	});
}

/**
 * Backticked tool-like names in a skill body (`x_y` or `x_y(args)`) that are
 * not in TOOL_SPECS, a config_propose target or a vault kind (`connector_key`).
 */
export function unknownTools(body: string): string[] {
	const known = new Set([
		...TOOL_SPECS.map((t) => t.name),
		...configTargets(),
		...zVaultKind.options,
	]);
	const named = [...body.matchAll(/`([^`\n]+)`/g)]
		.map((m) => (m[1] as string).replace(/\(.*$/, "").trim())
		.filter((n) => TOOL_NAME.test(n));
	return [...new Set(named.filter((n) => !known.has(n)))].sort();
}
