import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { repoRoot } from "./harness/prices.js";

/** The plugin shipped in the repo (plan 5): skills under `<dir>/skills/<name>/`. */
export function defaultPluginDir(): string {
	return join(repoRoot(), "plugin");
}

export interface LoadedSkills {
	/** Text for claude's --append-system-prompt, or the front of codex's prompt. */
	text: string;
	/** sha256 over each skill's files (relative path, NUL, content; sorted), for meta.json. */
	skills: { name: string; sha256: string }[];
}

const PREFACE =
	"下面是 Houseview 技能的正文（相当于你已经读过这些 SKILL.md 和它们的参考文件）。这是无人值守运行：没有人能回答问题，也不能读文件或用 shell；数据只从 houseview 工具取。";

const stripFrontmatter = (t: string) =>
	t.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

function files(dir: string): string[] {
	const out: string[] = [];
	const walk = (d: string): void => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
		)) {
			const p = join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.isFile()) out.push(p);
		}
	};
	walk(dir);
	return out;
}

/**
 * Reads the named skills from `pluginDir/skills` (〔我定〕9): each SKILL.md
 * body under `## 技能：<name>`, its other .md files under `### <file>`.
 * Throws (in Chinese) when a skill is missing.
 */
export function loadSkills(
	pluginDir: string,
	names: readonly string[],
): LoadedSkills {
	if (names.length === 0) return { text: "", skills: [] };
	const parts = [PREFACE];
	const skills: LoadedSkills["skills"] = [];
	for (const name of names) {
		const dir = join(pluginDir, "skills", name);
		if (!existsSync(join(dir, "SKILL.md")))
			throw new Error(`技能 ${name} 不存在（${dir}/SKILL.md）`);
		const h = createHash("sha256");
		const body: string[] = [];
		for (const f of files(dir)) {
			const rel = relative(dir, f).split(sep).join("/");
			const content = readFileSync(f, "utf8");
			h.update(rel).update("\0").update(content).update("\0");
			if (rel === "SKILL.md")
				body.unshift(`## 技能：${name}\n\n${stripFrontmatter(content)}`);
			else if (rel.endsWith(".md"))
				body.push(`### ${rel}\n\n${content.trim()}`);
		}
		parts.push(...body);
		skills.push({ name, sha256: h.digest("hex") });
	}
	return { text: parts.join("\n\n"), skills };
}
