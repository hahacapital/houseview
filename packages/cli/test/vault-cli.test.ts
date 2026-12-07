import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";

const main = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"src",
	"main.ts",
);
const PASS = "hv-test-passphrase-42";
let home: string;
let scratch: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "hv-vc-"));
	scratch = mkdtempSync(join(tmpdir(), "hv-vc-in-"));
});

afterEach(() => {
	try {
		const pid = Number(
			readFileSync(join(home, "run", "houseviewd.lock"), "utf8"),
		);
		if (pid > 0) process.kill(pid, "SIGKILL");
	} catch {
		/* not running */
	}
	// The passphrase never lands anywhere in the data directory.
	const walk = (d: string): string[] =>
		readdirSync(d).flatMap((n) => {
			const p = join(d, n);
			const st = statSync(p, { throwIfNoEntry: false });
			if (!st) return [];
			if (st.isDirectory()) return walk(p);
			return st.isFile() && readFileSync(p).includes(PASS) ? [p] : [];
		});
	expect(walk(home)).toEqual([]);
	rmSync(home, { recursive: true, force: true });
	rmSync(scratch, { recursive: true, force: true });
});

/** Runs the CLI; `lines` are fed on fd 3 (HOUSEVIEW_PASSPHRASE_FD) like typed passphrases. */
function hv(args: string[], lines?: string[]) {
	let fd: number | undefined;
	if (lines) {
		const f = join(scratch, `in-${Math.random()}`);
		writeFileSync(f, lines.map((l) => `${l}\n`).join(""));
		fd = openSync(f, "r");
	}
	try {
		const r = spawnSync(
			process.execPath,
			[...process.execArgv, "--import", "tsx", main, ...args],
			{
				env: {
					...process.env,
					HOUSEVIEW_HOME: home,
					...(fd === undefined ? {} : { HOUSEVIEW_PASSPHRASE_FD: "3" }),
				},
				stdio: ["ignore", "pipe", "pipe", fd ?? "ignore"],
				encoding: "utf8",
				timeout: 60_000,
			},
		);
		return { code: r.status, out: r.stdout, err: r.stderr };
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

const vaultBin = () => join(home, "vault", "vault.bin");

test("vault init: two different entries are refused", {
	timeout: 90_000,
}, () => {
	const r = hv(["vault", "init"], [PASS, `${PASS}-typo`]);
	expect(r.code).not.toBe(0);
	expect(r.err).toContain("两次输入的口令不一样");
	expect(existsSync(vaultBin())).toBe(false);
});

test("vault init without a daemon writes vault.bin (0600)", {
	timeout: 90_000,
}, () => {
	const r = hv(["vault", "init"], [PASS, PASS]);
	expect(r.code, r.err).toBe(0);
	expect(statSync(vaultBin()).mode & 0o777).toBe(0o600);
	expect(r.out + r.err).not.toContain(PASS);
	const again = hv(["vault", "init"], [PASS, PASS]);
	expect(again.code).not.toBe(0);
	expect(again.err).toContain("已经存在");
});

test("a passphrase is never taken from the command line", {
	timeout: 90_000,
}, () => {
	expect(hv(["vault", "unlock", PASS]).code).not.toBe(0);
	expect(hv(["unlock", PASS]).code).not.toBe(0);
	expect(hv(["vault", "init", "--passphrase", PASS]).code).not.toBe(0);
	// Not a terminal and no test fd: refuse rather than read a pipe.
	const r = hv(["unlock"]);
	expect(r.code).not.toBe(0);
	expect(r.err).toContain("终端");
});

// ~10 tsx CLI calls, each up to its 60 s limit under heavy load: a backstop only.
test("unlock, status and lock through the daemon", { timeout: 600_000 }, () => {
	const start = hv(["daemon", "start"]);
	expect(start.code, start.err).toBe(0);
	const pid = Number(start.out.trim());

	const init = hv(["vault", "init"], [PASS, PASS]);
	expect(init.code, init.err).toBe(0);
	expect(JSON.parse(hv(["vault", "status"]).out)).toMatchObject({
		initialized: true,
		locked: false,
	});

	expect(hv(["vault", "lock"]).code).toBe(0);
	expect(JSON.parse(hv(["vault", "status"]).out)).toMatchObject({
		locked: true,
	});

	const bad = hv(["unlock"], ["hv-wrong-passphrase-77"]);
	expect(bad.code).not.toBe(0);
	expect(bad.err).toContain("口令不对");
	expect(bad.err).not.toContain("hv-wrong-passphrase-77");

	const ok = hv(["unlock"], [PASS]);
	expect(ok.code, ok.err).toBe(0);
	expect(ok.out).toContain("已解锁");
	expect(JSON.parse(hv(["vault", "status"]).out)).toMatchObject({
		locked: false,
	});

	// The passphrase never appears in the daemon's command line.
	if (existsSync(`/proc/${pid}/cmdline`))
		expect(readFileSync(`/proc/${pid}/cmdline`).includes(PASS)).toBe(false);

	expect(hv(["daemon", "stop"]).code).toBe(0);
	const st = hv(["vault", "status"]);
	expect(JSON.parse(st.out)).toMatchObject({
		initialized: true,
		daemon: false,
	});
});
