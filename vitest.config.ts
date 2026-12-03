import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["packages/*/test/**/*.test.ts"],
		// Daemons started by tests poll Telegram when a bot token is set: never the real one.
		env: { TELEGRAM_BOT_TOKEN: "", TELEGRAM_API_BASE: "" },
	},
});
