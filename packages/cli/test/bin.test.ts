import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

const bin = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"bin",
	"houseview",
);
let tmp: string;
beforeAll(() => {
	tmp = mkdtempSync(join(tmpdir(), "hv-bin-"));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("bin is executable", () => {
	expect(statSync(bin).mode & 0o111).not.toBe(0);
});

test("bin works from another directory and through a symlink", () => {
	const dir = join(tmp, "a b", "bin");
	mkdirSync(dir, { recursive: true });
	const link = join(dir, "houseview");
	symlinkSync(bin, link);
	const link2 = join(tmp, "second");
	symlinkSync(link, link2);
	const cwd = join(tmp, "elsewhere");
	mkdirSync(cwd);
	for (const l of [link, link2]) {
		const r = spawnSync(l, ["--help"], {
			cwd,
			encoding: "utf8",
			timeout: 60_000,
			env: { ...process.env, HOUSEVIEW_HOME: join(tmp, "home") },
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("daemon");
	}
}, 120_000);
