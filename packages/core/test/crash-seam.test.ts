import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const CRASH = fileURLToPath(new URL("../src/daemon/crash.ts", import.meta.url));

/** Runs crashPoint("after_push_http") in a child with `env`; how it ended. */
function probe(env: Record<string, string>) {
	const r = spawnSync(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`const { crashPoint } = await import(process.argv[1]);
crashPoint("after_push_http");
process.stdout.write("alive");`,
			CRASH,
		],
		{
			encoding: "utf8",
			env: {
				PATH: process.env.PATH ?? "",
				HOME: process.env.HOME ?? "",
				...env,
			},
		},
	);
	return { signal: r.signal, out: r.stdout };
}

test("the crash seam fires only under NODE_ENV=test, at the named point", {
	timeout: 30_000,
}, () => {
	expect(
		probe({ NODE_ENV: "test", HOUSEVIEW_TEST_CRASH_AT: "after_push_http" }),
	).toEqual({ signal: "SIGKILL", out: "" });
	const cases: Record<string, string>[] = [
		{ HOUSEVIEW_TEST_CRASH_AT: "after_push_http" },
		{ NODE_ENV: "production", HOUSEVIEW_TEST_CRASH_AT: "after_push_http" },
		{ NODE_ENV: "test", HOUSEVIEW_TEST_CRASH_AT: "after_schedule_inbox" },
		{ NODE_ENV: "test" },
	];
	for (const env of cases)
		expect(probe(env)).toEqual({ signal: null, out: "alive" });
});
