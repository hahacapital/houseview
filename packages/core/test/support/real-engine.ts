import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { findDataEngineDir } from "../../src/dataengine/supervisor.js";

/** Why the real DataEngine cannot run here, or null when it can (uv on PATH and dataengine/.venv). */
export function realEngineMissing(): string | null {
	if (spawnSync("uv", ["--version"]).status !== 0) return "uv is not on PATH";
	if (!existsSync(join(findDataEngineDir(), ".venv")))
		return "dataengine/.venv is missing; run `uv sync --project dataengine --frozen`";
	return null;
}

/**
 * Tests that need the real engine are skipped when it is missing, unless
 * HOUSEVIEW_REQUIRE_UV=1, which turns the skip into a failure with `error`.
 */
export function realEngineGate(
	missing: string | null,
	env: NodeJS.ProcessEnv = process.env,
): { skip: boolean; error: string | null } {
	if (missing === null) return { skip: false, error: null };
	if (env.HOUSEVIEW_REQUIRE_UV === "1")
		return {
			skip: false,
			error: `HOUSEVIEW_REQUIRE_UV=1 but the real DataEngine cannot run: ${missing}`,
		};
	return { skip: true, error: null };
}

export const REAL_ENGINE = realEngineGate(realEngineMissing());

/** Call in beforeAll of a real-engine suite: fails it when the engine is required but missing. */
export function requireRealEngine(): void {
	if (REAL_ENGINE.error !== null) throw new Error(REAL_ENGINE.error);
}

/** Environment for spawning the real engine: uv never reaches the network. */
export function offlineEnv(
	env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	return { ...env, UV_OFFLINE: "1" };
}
