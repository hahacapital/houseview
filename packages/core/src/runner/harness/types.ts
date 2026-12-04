export type HarnessName = "claude" | "codex";

export interface ToolCall {
	name: string;
	args: unknown;
	result: string;
	isError: boolean;
}

/** What one harness run came to, parsed from its output stream. */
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
