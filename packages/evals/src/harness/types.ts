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
	shim: { command: string; args: string[] };
	rawOut: string; // 原始输出写到这个路径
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
	error?: string;
}
export interface Harness {
	name: HarnessName;
	/** 预检：可执行文件存在且能打印版本；失败时抛错，消息说明原因。 */
	version(): Promise<string>;
	run(r: HarnessRun): Promise<Transcript>;
}
