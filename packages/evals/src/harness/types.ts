export type HarnessName = "claude" | "codex";
export interface HarnessRun {
	prompt: string;
	workdir: string;
	caseHome: string;
	model?: string;
	budgetUsd: number;
	maxTurns: number;
	timeoutMs: number;
	signal?: AbortSignal;
	/** The houseview MCP server: bundleCommand() in runs, shimCommand() in some tests. */
	shim: { command: string; args: string[] };
	/**
	 * Run with the plugin's skills (claude: --plugin-dir; codex: skills copied
	 * into the workdir). Undefined: tools only (--no-plugin).
	 */
	pluginDir?: string;
	rawOut: string; // 原始输出写到这个路径
	/** Test seam: extra variable names the child may see (see harnessEnv). */
	passEnv?: string[];
}
export interface ToolCall {
	name: string;
	args: unknown;
	result: string;
	isError: boolean;
}
export interface Transcript {
	harness: HarnessName;
	status:
		| "ok"
		| "error"
		| "timeout"
		| "over_budget"
		| "max_turns"
		| "env_leak"
		| "aborted";
	answer: string;
	toolCalls: ToolCall[];
	shellCalls: number;
	costUsd: number | null;
	costEstimated: boolean;
	tokens: { input: number; output: number; cachedInput: number };
	model: string | null;
	/** houseview skills the agent loaded (claude `Skill` calls), in order */
	skills?: string[];
	error?: string;
}
export interface PreflightOptions {
	/** the run uses the plugin (see HarnessRun.pluginDir) */
	pluginDir?: string;
	/** Test seam: extra variable names the child may see (see harnessEnv). */
	passEnv?: string[];
}
export interface Harness {
	name: HarnessName;
	/** 预检：可执行文件存在且能打印版本；失败时抛错，消息说明原因。 */
	version(): Promise<string>;
	/**
	 * 预检：已登录（用和用例相同的环境，不调用模型）；codex 还要求模型在价格表里。
	 * `model` 是 eval run --model，没给时是 undefined。失败时抛错。
	 */
	preflight(model?: string, o?: PreflightOptions): Promise<void>;
	run(r: HarnessRun): Promise<Transcript>;
}
