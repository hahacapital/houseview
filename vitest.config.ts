import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.test.ts"],
		// Many tests start real child processes: tsx (which transpiles the CLI and core),
		// bubblewrap, or the MCP shim a daemon's startup self-check launches. On a loaded
		// machine (other worktrees' suites, load 10-40) one start can take tens of seconds,
		// far past vitest's 5 s / 10 s defaults. No timing assertion depends on these: they
		// only end a test that has really hung.
		testTimeout: 60_000,
		hookTimeout: 60_000,
		// Daemons started by tests poll Telegram when a bot token is set: never the real one.
		env: { TELEGRAM_BOT_TOKEN: "", TELEGRAM_API_BASE: "" },
	},
});
