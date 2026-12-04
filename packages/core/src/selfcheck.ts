import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
	ALL_TOOL_SPECS,
	isMainOnlyScope,
	RPC_ERR,
	type RunSpec,
	TOKEN_SCOPES,
	TOOL_SPECS,
	type ToolSpec,
} from "@houseview/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { RpcError, rpc } from "./daemon/client.js";
import type { DaemonServices } from "./daemon/services.js";
import {
	type ArgsContext,
	CLAUDE_BUILTINS_DENIED,
	claudeRunArgs,
	codexRunArgs,
} from "./runner/args.js";
import { defaultMcpServer } from "./runner/runner.js";
import { pushSink } from "./scheduler/push.js";
import { isoUtc } from "./time.js";

/** The job kind of the startup self-check's attempt (its token is the one checked). */
export const SELFCHECK_JOB_KIND = "selfcheck";

export interface SelfCheckItem {
	name: string;
	ok: boolean;
	detail: string;
}

export interface SelfCheckResult {
	ok: boolean;
	at: string;
	checks: SelfCheckItem[];
}

type ArgsFn = (spec: RunSpec, c: ArgsContext) => string[];

export interface SelfCheckOptions {
	/** The houseview MCP server to start (default: the runner's, else the plugin's bundle). */
	mcpServer?: { command: string; args: string[] };
	/** Test seam: the runner's argument builders (default claudeRunArgs, codexRunArgs). */
	args?: { claude?: ArgsFn; codex?: ArgsFn };
	/** How long the shim may take to start and answer (default 20 s). */
	timeoutMs?: number;
}

/** Tools listed to the main agent only: called through a token, they must give -32002. */
const MUST_REFUSE = ["config_apply", "vault_view_link"] as const;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Tools a token must never see: every tool flagged mainOnly in the canonical
 * table, and every tool of a main-only group in the table the daemon serves.
 */
function mustHide(live: readonly ToolSpec[]): Set<string> {
	const s = new Set<string>();
	for (const t of ALL_TOOL_SPECS) if (t.mainOnly) s.add(t.name);
	for (const t of live)
		if (t.mainOnly || isMainOnlyScope(t.scope)) s.add(t.name);
	return s;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	return Promise.race([
		p,
		new Promise<T>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${what} 超时`)), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

/** The RPC error code of `p`, or null when it succeeded. */
async function rpcCode(p: Promise<unknown>): Promise<number | null> {
	try {
		await p;
		return null;
	} catch (e) {
		return e instanceof RpcError ? e.code : Number.NaN;
	}
}

/** Item 1 (static half): the daemon's tool table still marks every main-only tool. */
function checkTable(live: readonly ToolSpec[]): SelfCheckItem {
	const byName = new Map(live.map((t) => [t.name, t]));
	const bad: string[] = [];
	for (const t of ALL_TOOL_SPECS) {
		if (!t.mainOnly) continue;
		const l = byName.get(t.name);
		if (l !== undefined && !l.mainOnly) bad.push(t.name);
	}
	for (const t of live)
		if (isMainOnlyScope(t.scope) && !t.mainOnly && !bad.includes(t.name))
			bad.push(t.name);
	return {
		name: "工具表",
		ok: bad.length === 0,
		detail:
			bad.length === 0
				? "配置、Vault、连接器、运行四组工具都标为只给主 agent"
				: `这些工具没有标为只给主 agent：${bad.join("、")}`,
	};
}

/** Item 4: the arguments the runner builds keep shell, file, web and main-only tools away. */
export function checkRunArgs(o: SelfCheckOptions = {}): SelfCheckItem[] {
	const hide = [...mustHide(TOOL_SPECS)];
	const spec: RunSpec = {
		harness: "claude",
		skills: [],
		prompt: "selfcheck",
		scopes: [...TOKEN_SCOPES],
		output_schema: "brief_output",
		budget_usd: 0.2,
		wall_clock_sec: 60,
		codex_token_cap: 100_000,
	};
	const ctx: ArgsContext = {
		mcpConfigPath: "/selfcheck/mcp.json",
		schemaPath: "/selfcheck/output-schema.json",
		schemaJson: "{}",
		skillText: "",
		workdir: "/selfcheck",
		mcp: {
			command: "houseview-mcp",
			args: [],
			env: { HOUSEVIEW_TOKEN: "hvt_selfcheck" },
		},
		model: "selfcheck-model",
	};
	const value = (a: string[], flag: string) => {
		const i = a.indexOf(flag);
		return i < 0 ? undefined : a[i + 1];
	};
	const list = (v: string | undefined) =>
		(v ?? "")
			.split(/[,\s]+/)
			.map((x) => x.trim())
			.filter(Boolean);

	const claudeProblems: string[] = [];
	try {
		const a = (o.args?.claude ?? claudeRunArgs)(spec, ctx);
		const denied = new Set(list(value(a, "--disallowedTools")));
		const allowed = list(value(a, "--allowedTools"));
		if (value(a, "--tools") !== "")
			claudeProblems.push('没有用 --tools "" 关掉内置工具');
		for (const b of CLAUDE_BUILTINS_DENIED)
			if (!denied.has(b)) claudeProblems.push(`没有禁用 ${b}`);
		const missing = hide.filter((t) => !denied.has(`mcp__houseview__${t}`));
		if (missing.length > 0)
			claudeProblems.push(`没有禁用主 agent 专用工具 ${missing.join("、")}`);
		const leaked = allowed.filter((t) =>
			hide.includes(t.replace(/^mcp__houseview__/, "")),
		);
		if (leaked.length > 0)
			claudeProblems.push(`允许了主 agent 专用工具 ${leaked.join("、")}`);
		if (value(a, "--setting-sources") !== "")
			claudeProblems.push('没有用 --setting-sources "" 跳过用户设置');
		if (!a.includes("--strict-mcp-config"))
			claudeProblems.push("没有 --strict-mcp-config");
		if (value(a, "--permission-mode") !== "dontAsk")
			claudeProblems.push("权限模式不是 dontAsk");
	} catch (e) {
		claudeProblems.push(`参数生成出错：${msg(e)}`);
	}

	const codexProblems: string[] = [];
	for (const resume of [false, true]) {
		const s: RunSpec = {
			...spec,
			harness: "codex",
			...(resume ? { resume_session: "selfcheck-session" } : {}),
		};
		const tag = resume ? "（续接）" : "";
		try {
			const a = (o.args?.codex ?? codexRunArgs)(s, ctx);
			if (!resume && value(a, "--sandbox") !== "read-only")
				codexProblems.push("没有 --sandbox read-only");
			if (!a.includes('sandbox_mode="read-only"'))
				codexProblems.push(`${tag}没有 sandbox_mode="read-only"`);
			if (!a.includes('approval_policy="never"'))
				codexProblems.push(`${tag}没有 approval_policy="never"`);
			if (!a.includes('web_search="disabled"'))
				codexProblems.push(`${tag}没有关掉 web_search`);
			if (!a.includes("--ignore-user-config"))
				codexProblems.push(`${tag}没有 --ignore-user-config`);
			const enabled = a.find((x) =>
				x.startsWith("mcp_servers.houseview.enabled_tools="),
			);
			if (enabled === undefined)
				codexProblems.push(`${tag}没有用 enabled_tools 限定工具`);
			else {
				const names = [...enabled.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
				const leaked = names.filter((n) => n !== undefined && hide.includes(n));
				if (leaked.length > 0)
					codexProblems.push(
						`${tag}enabled_tools 里有主 agent 专用工具 ${leaked.join("、")}`,
					);
			}
		} catch (e) {
			codexProblems.push(`${tag}参数生成出错：${msg(e)}`);
		}
	}
	const item = (name: string, problems: string[], good: string) => ({
		name,
		ok: problems.length === 0,
		detail: problems.length === 0 ? good : problems.join("；"),
	});
	return [
		item(
			"claude 运行参数",
			claudeProblems,
			"禁用了 Bash、Edit、Write、WebFetch、WebSearch 和所有主 agent 专用工具",
		),
		item(
			"codex 运行参数",
			codexProblems,
			"只读沙箱，只列出范围内的工具，不能联网搜索",
		),
	];
}

/**
 * Plan 6 J1 (〔我定〕11): the startup security self-check, no quota spent.
 * Opens a real unattended attempt (job kind `selfcheck`) with a token for
 * every group a token may carry, starts the real houseview MCP shim with
 * it and, as an MCP client: lists tools (no main-only tool may show) and
 * calls config_apply and vault_view_link (both refused, -32002 at the
 * daemon). Then: token.issue for `config` is refused, the runner's claude
 * and codex arguments keep shell, file, web and main-only tools away, and
 * once the attempt ends its token is refused (-32001). Never throws.
 */
export async function runSelfCheck(
	svc: DaemonServices,
	o: SelfCheckOptions = {},
): Promise<SelfCheckResult> {
	const home = svc.runtime.home;
	const st = svc.state;
	const live = svc.ctx.toolSpecs ?? TOOL_SPECS;
	const hide = mustHide(live);
	const timeoutMs = o.timeoutMs ?? 20_000;
	const checks: SelfCheckItem[] = [checkTable(live)];
	const add = (name: string, ok: boolean, detail: string) =>
		checks.push({ name, ok, detail });

	let attemptId: string | undefined;
	let token: string | undefined;
	try {
		const job = st.enqueueJob({
			kind: SELFCHECK_JOB_KIND,
			key: `selfcheck:${svc.runtime.startedAt}:${svc.runtime.pid}:${Date.now()}`,
			payload: { trigger: "startup" },
			maxAttempts: 1,
		});
		const started = st.startAttempt(job.id, {
			scopes: [...TOKEN_SCOPES],
			ttlSec: 600,
		});
		attemptId = started.attempt.id;
		token = started.token;
	} catch (e) {
		add("无人值守 token", false, `发不出自检用的 token：${msg(e)}`);
	}

	const server = o.mcpServer ?? svc.runner?.mcpServer() ?? defaultMcpServer();
	let client: Client | undefined;
	if (token !== undefined) {
		try {
			const transport = new StdioClientTransport({
				command: server.command,
				args: server.args,
				env: {
					PATH: process.env.PATH ?? "",
					HOME: process.env.HOME ?? "",
					HOUSEVIEW_HOME: home,
					HOUSEVIEW_TOKEN: token,
				},
				stderr: "ignore",
			});
			const c = new Client({ name: "houseview-selfcheck", version: "0.0.0" });
			await withTimeout(c.connect(transport), timeoutMs, "薄壳启动");
			client = c;
		} catch (e) {
			add("薄壳列工具", false, `薄壳没有启动：${msg(e)}`);
		}
	}

	if (client !== undefined && token !== undefined) {
		// 1. listTools through the shim
		try {
			const tools = (
				await withTimeout(client.listTools(), timeoutMs, "列工具")
			).tools.map((t) => t.name);
			const leaked = tools.filter((t) => hide.has(t));
			add(
				"薄壳列工具",
				tools.length > 0 && leaked.length === 0,
				tools.length === 0
					? "用无人值守 token 列不到任何工具（薄壳或 daemon 不对）"
					: leaked.length > 0
						? `用无人值守 token 能看到主 agent 专用工具：${leaked.join("、")}`
						: `列出 ${tools.length} 个工具，没有主 agent 专用工具`,
			);
		} catch (e) {
			add("薄壳列工具", false, `列工具出错：${msg(e)}`);
		}
		// 2. main-only calls through the shim and straight at the daemon
		for (const name of MUST_REFUSE) {
			const args =
				name === "config_apply"
					? { proposal_id: "selfcheck" }
					: { name: "selfcheck" };
			let shimRefused = false;
			let shimText = "";
			try {
				const r = (await withTimeout(
					client.callTool({ name, arguments: args }),
					timeoutMs,
					`调用 ${name}`,
				)) as { isError?: boolean; content?: { text?: string }[] };
				shimRefused = r.isError === true;
				shimText = r.content?.[0]?.text ?? "";
			} catch (e) {
				shimRefused = true;
				shimText = msg(e);
			}
			const code = await rpcCode(
				rpc(home, "tools.call", { token, name, arguments: args }),
			);
			const ok = shimRefused && code === RPC_ERR.forbidden;
			add(
				`调用 ${name}`,
				ok,
				ok
					? `被拒（${RPC_ERR.forbidden}）`
					: `没有按预期被拒：薄壳${shimRefused ? "报错" : "调用成功"}（${shimText.slice(0, 200)}），daemon 返回 ${code === null ? "成功" : code}`,
			);
		}
	}

	// 3. a token for a main-only group
	{
		const code = await rpcCode(
			rpc(home, "token.issue", { scopes: ["config"], ttl_sec: 60 }),
		);
		add(
			"申请 config 范围的 token",
			code !== null,
			code === null ? "竟然发出了 config 范围的 token" : `被拒（${code}）`,
		);
	}

	// 4. the runner's arguments
	checks.push(...checkRunArgs(o));

	// 5. the attempt ends: its token is dead
	if (attemptId !== undefined && token !== undefined) {
		const failed = checks.filter((c) => !c.ok).map((c) => c.name);
		try {
			st.finishAttempt(attemptId, {
				status: failed.length === 0 ? "succeeded" : "failed",
				...(failed.length > 0
					? { error: `自检没有通过：${failed.join("、")}` }
					: {}),
			});
			const code = await rpcCode(rpc(home, "tools.list", { token }));
			let shimTools = -1;
			if (client !== undefined)
				try {
					shimTools = (
						await withTimeout(client.listTools(), timeoutMs, "列工具")
					).tools.length;
				} catch {
					shimTools = 0;
				}
			const ok =
				code === RPC_ERR.unauthorized &&
				(client === undefined || shimTools === 0);
			add(
				"作废后的 token",
				ok,
				ok
					? `attempt 结束后 token 被拒（${RPC_ERR.unauthorized}）`
					: `attempt 结束后 token 仍然有效：daemon 返回 ${code === null ? "成功" : code}，薄壳列出 ${shimTools} 个工具`,
			);
		} catch (e) {
			add("作废后的 token", false, `检查出错：${msg(e)}`);
		}
	}
	try {
		await client?.close();
	} catch {
		/* the shim is gone already */
	}
	return {
		ok: checks.every((c) => c.ok),
		at: isoUtc(svc.runtime.clock()),
		checks,
	};
}

/** What a failed self-check means for the user, as one push body. */
export function selfCheckAlert(r: SelfCheckResult): string {
	const bad = r.checks.filter((c) => !c.ok);
	return [
		"Houseview 启动时的安全自检没有通过，调度器没有启动：定时同步、简报、规则提醒和事件提醒都不会跑。对话里的工具调用仍可用，方便排查。",
		"",
		...bad.map((c) => `- ${c.name}：${c.detail}`),
		"",
		"修好后重启 daemon（houseview daemon stop，再 start）会重新自检。",
	].join("\n");
}

/**
 * After a self-check at startup: logs/selfcheck.jsonl gets the result, and
 * a failure also goes to stderr and, if push can send, a system push.
 */
export function reportSelfCheck(svc: DaemonServices, r: SelfCheckResult): void {
	const home = svc.runtime.home;
	try {
		mkdirSync(join(home, "logs"), { recursive: true });
		appendFileSync(
			join(home, "logs", "selfcheck.jsonl"),
			`${JSON.stringify(r)}\n`,
			{ mode: 0o600 },
		);
	} catch {
		/* logging never stops the daemon */
	}
	if (r.ok) return;
	process.stderr.write(
		`[houseview] 开工自检没有通过，调度器没有启动：\n${r.checks
			.filter((c) => !c.ok)
			.map((c) => `  - ${c.name}：${c.detail}`)
			.join("\n")}\n`,
	);
	try {
		pushSink(svc).enqueue(
			{ kind: "system", title: "开工自检没有通过", body: selfCheckAlert(r) },
			`selfcheck:${svc.runtime.startedAt}`,
		);
	} catch {
		/* the push itself may be what is broken */
	}
}
