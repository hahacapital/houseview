import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
	binVersion,
	codexLogin,
	DISABLED_FEATURES,
	defaultPricesFile,
	emptyParsed,
	finish,
	harnessEnv,
	loadPrices,
	parseCodex,
	preflightRun,
	saveRaw,
	spawnCapture,
	spawnFailure,
	toml,
} from "@houseview/core/harness";
import { pluginSkillNames } from "../plugin.js";
import type {
	Harness,
	HarnessRun,
	PreflightOptions,
	Transcript,
} from "./types.js";

export {
	defaultPricesFile,
	loadPrices,
	type PriceTable,
	parseCodexEvents,
} from "@houseview/core/harness";

/**
 * Skill settings. Without the plugin: no skills at all. With it (PROBE.md
 * 计划 5 F7, variant d): the plugin's skills sit in the workdir's
 * `.agents/skills`, `skills.include_instructions` keeps its default (false
 * would drop those too), the bundled system skills are off, and every user
 * skill found under userSkillRoots() is turned off by path.
 */
function skillConfig(plugin: boolean, userSkills: readonly string[]): string[] {
	if (!plugin) return ["skills.include_instructions=false"];
	return [
		"skills.bundled.enabled=false",
		`skills.config=[${userSkills.map((p) => `{path=${toml(p)},enabled=false}`).join(",")}]`,
	];
}

/** Plugin mode only: AGENTS.md (the skill bodies) must not be truncated. */
const PROJECT_DOC_MAX_BYTES = 1048576;

/** Everything that keeps codex to houseview, shared by exec and the skills preflight. */
function isolationArgs(
	plugin: boolean,
	userSkills: readonly string[],
): string[] {
	return [
		// --ignore-user-config leaves account apps (codex_apps MCP), plugins,
		// hooks, user skills and web search on (smoke run, 2026-12-02)
		...DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
		...(plugin
			? [
					'web_search="disabled"',
					// the skill bodies in AGENTS.md come to ~37 KB, over the 32 KiB default
					`project_doc_max_bytes=${PROJECT_DOC_MAX_BYTES}`,
					...skillConfig(true, userSkills),
				]
			: [...skillConfig(false, userSkills), 'web_search="disabled"']
		).flatMap((kv) => ["-c", kv]),
	];
}

/**
 * Flag set verified against codex in PROBE.md, in order. `userSkills` are
 * the SKILL.md paths to turn off when running with the plugin.
 */
export function codexArgs(
	r: HarnessRun,
	userSkills: readonly string[] = [],
): string[] {
	const a = [
		"exec",
		"--json",
		"--ephemeral",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--sandbox",
		"read-only",
		"-C",
		r.workdir,
		"-c",
		`mcp_servers.houseview.command=${toml(r.shim.command)}`,
		"-c",
		`mcp_servers.houseview.args=[${r.shim.args.map(toml).join(",")}]`,
		"-c",
		`mcp_servers.houseview.env={HOUSEVIEW_HOME=${toml(r.caseHome)}}`,
		"-c",
		"mcp_servers.houseview.tool_timeout_sec=360",
		"-c",
		'mcp_servers.houseview.default_tools_approval_mode="approve"',
		"-c",
		'approval_policy="never"',
		...isolationArgs(r.pluginDir !== undefined, userSkills),
	];
	if (r.model) a.push("-m", r.model);
	a.push("--", r.prompt);
	return a;
}

/**
 * Where codex finds user and admin skills (PROBE.md 计划 5 F7). The bundled
 * ones under `<codex home>/skills/.system` are listed too: turning them off
 * by path as well as by `skills.bundled.enabled=false` does no harm.
 */
export function userSkillRoots(env: NodeJS.ProcessEnv = process.env): string[] {
	const home = env.HOME ?? "";
	const codexHome = env.CODEX_HOME || join(home, ".codex");
	return [
		join(home, ".agents", "skills"),
		join(codexHome, "skills"),
		"/etc/codex/skills",
	];
}

/** Every SKILL.md under `roots` (read only; nested and hidden dirs too), sorted. */
export function enumerateUserSkills(roots: readonly string[]): string[] {
	const out: string[] = [];
	const walk = (d: string, depth: number): void => {
		let names: string[];
		try {
			names = readdirSync(d);
		} catch {
			return; // missing or unreadable root
		}
		for (const n of names) {
			const p = join(d, n);
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(p);
			} catch {
				continue;
			}
			if (st.isDirectory()) {
				if (depth < 6) walk(p, depth + 1);
			} else if (n === "SKILL.md") out.push(p);
		}
	};
	for (const r of roots) walk(r, 0);
	return out.sort();
}

/**
 * The skills `codex debug prompt-input` shows the model: the entries of the
 * `<skills_instructions>` block, each with its skill root expanded. `skills`
 * is null when the block is missing. Throws on output that is not JSON.
 */
export function promptInputSkills(stdout: string): {
	skills: { name: string; root: string }[] | null;
} {
	let v: unknown;
	try {
		v = JSON.parse(stdout);
	} catch {
		throw new Error("codex debug prompt-input did not print JSON");
	}
	let block: string | null = null;
	const walk = (x: unknown): void => {
		if (block !== null) return;
		if (typeof x === "string") {
			const m = /<skills_instructions>([\s\S]*?)<\/skills_instructions>/.exec(
				x,
			);
			if (m) block = m[1] ?? "";
		} else if (Array.isArray(x)) x.forEach(walk);
		else if (x && typeof x === "object") Object.values(x).forEach(walk);
	};
	walk(v);
	if (block === null) return { skills: null };
	const text: string = block;
	const roots = new Map<string, string>();
	for (const m of text.matchAll(/^- `(\w+)` = `([^`]*)`\s*$/gm))
		roots.set(m[1] as string, m[2] as string);
	const skills: { name: string; root: string }[] = [];
	// every entry-like line ("- …" that is not a roots-table line) must parse,
	// or an unreadable entry would slip past the isolation check (fail closed)
	const entries = text
		.split("\n")
		.filter((l) => l.startsWith("- ") && !/^- `\w+` = `/.test(l));
	for (const m of text.matchAll(/^- ([^:\n]+?): .*\(file: ([^)]*)\)\s*$/gm)) {
		// "r0/<dir>/SKILL.md" against the roots table, or an absolute path
		const file = m[2] as string;
		const keyed = /^(\w+)\/[^/]+\/SKILL\.md$/.exec(file);
		const root =
			keyed && roots.has(keyed[1] as string)
				? (roots.get(keyed[1] as string) as string)
				: dirname(dirname(file));
		skills.push({ name: m[1] as string, root });
	}
	// the block's intro also says "stored in a `SKILL.md` file": count the list only
	const list = text.slice(Math.max(0, text.indexOf("### Available skills")));
	const files = (list.match(/SKILL\.md/g) ?? []).length;
	if (entries.length !== skills.length || files !== skills.length) {
		throw new Error(
			`codex debug prompt-input 的技能清单有条目解析不了（${entries.length} 行、${files} 个 SKILL.md，只读懂 ${skills.length} 个），按没隔离处理`,
		);
	}
	return { skills };
}

const canon = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
};

const AGENTS_PREFACE =
	"评测环境没有 shell，下面预先给出 Houseview 插件各技能的正文（相当于你已经读过这些 SKILL.md）。";

function skillFiles(dir: string): string[] {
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

const stripFrontmatter = (t: string) =>
	t.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();

/**
 * Codex runs here without a shell, so it cannot read SKILL.md the way it does
 * in real use (PROBE.md 计划 5, Task 10 smoke run). The bodies go into the
 * workdir's AGENTS.md instead: each skill under `## 技能：<name>`, its extra
 * reference files under `### <file>`.
 */
function agentsMd(skillsDir: string): string {
	const parts = [AGENTS_PREFACE];
	const names = readdirSync(skillsDir, { withFileTypes: true })
		.filter(
			(e) => e.isDirectory() && existsSync(join(skillsDir, e.name, "SKILL.md")),
		)
		.map((e) => e.name)
		.sort();
	for (const n of names) {
		const dir = join(skillsDir, n);
		parts.push(
			`## 技能：${n}\n\n${stripFrontmatter(readFileSync(join(dir, "SKILL.md"), "utf8"))}`,
		);
		for (const f of skillFiles(dir)) {
			const rel = relative(dir, f).split(sep).join("/");
			if (rel === "SKILL.md") continue;
			parts.push(`### ${rel}\n\n${readFileSync(f, "utf8").trim()}`);
		}
	}
	return `${parts.join("\n\n")}\n`;
}

/**
 * Puts the plugin's skills where codex finds them (`<workdir>/.agents/skills`)
 * and their bodies in `<workdir>/AGENTS.md`.
 */
function installSkills(pluginDir: string, workdir: string): void {
	const dest = join(workdir, ".agents", "skills");
	mkdirSync(dest, { recursive: true });
	cpSync(join(pluginDir, "skills"), dest, { recursive: true });
	writeFileSync(join(workdir, "AGENTS.md"), agentsMd(dest));
}

/**
 * `codex debug prompt-input` has no --ignore-user-config: it reads the real
 * ~/.codex/config.toml and starts (stdio) or connects to (url) the user's MCP
 * servers before printing (PROBE.md 计划 5). ~1–2 s here, but a slow server
 * can take up to its startup timeout, so it gets far more than 30 s.
 */
export const PROMPT_INPUT_TIMEOUT_MS = 120_000;

export function codexHarness(
	bin = "codex",
	pricesFile = defaultPricesFile(),
	o: {
		/** where user skills are looked up; default userSkillRoots() */
		skillRoots?: string[];
		/** default PROMPT_INPUT_TIMEOUT_MS */
		promptInputTimeoutMs?: number;
	} = {},
): Harness {
	const userSkills = () =>
		enumerateUserSkills(o.skillRoots ?? userSkillRoots());

	/**
	 * With the plugin, the skills the model would see must be exactly the
	 * plugin's (F7 verified the switches only through prompt-input). Runs
	 * `codex debug prompt-input` (no model call) with the same isolation
	 * flags in a throwaway workdir holding the plugin's skills. The MCP
	 * overrides are left out: prompt-input would start the server, which has
	 * its own preflight (checkHouseviewMcp).
	 */
	async function skillsPreflight(pluginDir: string, passEnv?: string[]) {
		const tmp = mkdtempSync(join(tmpdir(), "hv-codex-skills-"));
		try {
			const work = join(tmp, "work");
			installSkills(pluginDir, work);
			const cap = await preflightRun(
				bin,
				["debug", "prompt-input", ...isolationArgs(true, userSkills())],
				{
					cwd: work,
					timeoutMs: o.promptInputTimeoutMs ?? PROMPT_INPUT_TIMEOUT_MS,
					...(passEnv ? { passEnv } : {}),
				},
			);
			if (cap.code !== 0)
				throw new Error(
					`codex debug prompt-input 失败（退出码 ${cap.code}${cap.timedOut ? "，超时" : ""}）`,
				);
			const { skills } = promptInputSkills(cap.stdout);
			const want = pluginSkillNames(pluginDir);
			const mine = canon(join(work, ".agents", "skills"));
			const listed = skills ?? [];
			const extra = listed
				.filter((k) => canon(k.root) !== mine || !want.includes(k.name))
				.map((k) => `${k.name}（${k.root}）`);
			const missing = want.filter((n) => !listed.some((k) => k.name === n));
			if (extra.length > 0 || missing.length > 0) {
				throw new Error(
					[
						"codex 的技能隔离没生效，评测没有开始",
						extra.length > 0 ? `多出的技能：${extra.join("，")}` : "",
						missing.length > 0
							? `缺少 houseview 的技能：${missing.join("，")}`
							: "",
					]
						.filter(Boolean)
						.join("；"),
				);
			}
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}

	return {
		name: "codex",
		version: () => binVersion(bin),
		async preflight(model?: string, p: PreflightOptions = {}): Promise<void> {
			// a model without a price has no cost estimate, so no budget either
			const prices = loadPrices(pricesFile);
			const m = model ?? prices.default_model;
			if (!prices.codex[m]) {
				throw new Error(
					`codex 模型 ${m} 不在 ${pricesFile} 的价格表里：花费没法估算，预算也就管不住；先把它的价格加进 prices.yaml`,
				);
			}
			await codexLogin(bin);
			if (p.pluginDir) await skillsPreflight(p.pluginDir, p.passEnv);
		},
		async run(r: HarnessRun): Promise<Transcript> {
			let prices: ReturnType<typeof loadPrices>;
			try {
				prices = loadPrices(pricesFile);
			} catch (e) {
				return {
					harness: "codex",
					...emptyParsed(),
					error: `cannot load prices: ${(e as Error).message}`,
				};
			}
			// codex never reports its model, so always name one explicitly
			const model = r.model ?? prices.default_model;
			let cap: Awaited<ReturnType<typeof spawnCapture>>;
			try {
				if (r.pluginDir) installSkills(r.pluginDir, r.workdir);
				cap = await spawnCapture(
					bin,
					codexArgs({ ...r, model }, r.pluginDir ? userSkills() : []),
					{
						cwd: r.workdir,
						env: harnessEnv(process.env, r.caseHome, r.passEnv),
						timeoutMs: r.timeoutMs,
						signal: r.signal,
					},
				);
			} catch (e) {
				return spawnFailure("codex", e);
			}
			saveRaw(r.rawOut, cap.stdout);
			// a houseview MCP server that fails to start leaves no trace in
			// the events, stderr or exit code (PROBE.md 计划 5 F8), so it
			// cannot be told apart per case: runEval checks it once per run
			const { t, hasResult } = parseCodex(cap.stdout, prices.codex, model);
			// codex has no spend cap of its own
			if (t.status === "ok" && t.costUsd !== null && t.costUsd > r.budgetUsd) {
				t.status = "over_budget";
				t.error = `estimated cost $${t.costUsd.toFixed(4)} > budget $${r.budgetUsd}`;
			}
			return finish("codex", cap, t, hasResult);
		},
	};
}
