import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The fixed fake secret every vault test stores; it must never leak to disk or output. */
export const FAKE_SECRET = "hv-test-secret-0123456789";

/**
 * Files under `dir` whose bytes contain `needle` as UTF-8, base64 or
 * URL-encoded. Empty means it leaked nowhere.
 */
export function filesContaining(dir: string, needle: string): string[] {
	const forms = [
		Buffer.from(needle, "utf8"),
		Buffer.from(Buffer.from(needle).toString("base64").replace(/=+$/, "")),
		Buffer.from(encodeURIComponent(needle)),
	];
	const hits: string[] = [];
	const walk = (d: string) => {
		for (const n of readdirSync(d)) {
			const p = join(d, n);
			const st = statSync(p, { throwIfNoEntry: false });
			if (!st) continue; // a socket or temp file vanished mid-walk
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) {
				const b = readFileSync(p);
				if (forms.some((f) => b.includes(f))) hits.push(p);
			}
		}
	};
	walk(dir);
	return hits;
}

/** Argon2id cost for tests: the minimum ops and 8 MiB, so suites stay fast under load. */
export const KDF_TEST = { ops: 1, mem: 8 * 1024 * 1024 };
