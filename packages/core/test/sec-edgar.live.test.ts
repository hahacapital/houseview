import { expect, test } from "vitest";
import { SecEdgarNews } from "../src/connectors/news/sec-edgar.js";
import { EnvSecretProvider } from "../src/secrets.js";

test.skipIf(!process.env.SEC_USER_AGENT)(
	"live: JNJ has 8-K filings in the last year",
	async () => {
		const c = new SecEdgarNews(["JNJ"], new EnvSecretProvider());
		const since = new Date(Date.now() - 365 * 86_400_000)
			.toISOString()
			.slice(0, 10);
		const rows = await c.fetch(since);
		expect(rows.length).toBeGreaterThan(0);
	},
	30_000,
);
