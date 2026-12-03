import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
	detectPlatform,
	installService,
	type Runner,
	serviceSpec,
	tsxCliPath,
	uninstallService,
} from "../src/service.js";

const NODE = "/usr/bin/node";
const REPO = "/opt/houseview";
const TSX = "/opt/houseview/node_modules/tsx/dist/cli.mjs";
const EXEC = `${NODE} ${TSX} ${REPO}/packages/cli/src/main.ts daemon run`;

let tmp: string;
let userHome: string;
let hvHome: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "hv-svc-"));
	userHome = join(tmp, "u");
	hvHome = join(tmp, "hv");
	mkdirSync(userHome);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function fakeRun(
	over: (
		cmd: string,
		args: string[],
	) => Partial<ReturnType<Runner>> | undefined = () => undefined,
) {
	const calls: string[] = [];
	const run: Runner = (cmd, args) => {
		calls.push([cmd, ...args].join(" "));
		return { code: 0, stdout: "", stderr: "", ...over(cmd, args) };
	};
	return { calls, run };
}

const base = (run: Runner, extra: object = {}) => ({
	platform: "linux" as NodeJS.Platform,
	userHome,
	hvHome,
	node: NODE,
	repo: REPO,
	tsxCli: TSX,
	user: "alice",
	uid: 1000,
	run,
	...extra,
});

const spec = (over: object = {}) =>
	serviceSpec({
		home: "/h/.houseview",
		userHome: "/h",
		node: NODE,
		repo: REPO,
		tsxCli: TSX,
		user: "alice",
		...over,
	});

test("systemd unit has the exact ExecStart and HOUSEVIEW_HOME", () => {
	const s = spec();
	expect(s.systemdUnit).toContain(`ExecStart=${EXEC}\n`);
	expect(s.systemdUnit).toContain("Environment=HOUSEVIEW_HOME=/h/.houseview\n");
	expect(s.systemdUnit).toContain("Restart=on-failure\n");
	expect(s.systemdUnit).toContain("WantedBy=default.target\n");
	expect(s.unitPath).toBe("/h/.config/systemd/user/houseviewd.service");
});

test("launchd plist has RunAtLoad and KeepAlive", () => {
	const s = spec();
	expect(s.plistPath).toBe(
		"/h/Library/LaunchAgents/com.houseview.daemon.plist",
	);
	expect(s.launchdPlist).toContain("<string>com.houseview.daemon</string>");
	for (const w of [
		NODE,
		TSX,
		`${REPO}/packages/cli/src/main.ts`,
		"daemon",
		"run",
	]) {
		expect(s.launchdPlist).toContain(`<string>${w}</string>`);
	}
	expect(s.launchdPlist).toContain("<key>HOUSEVIEW_HOME</key>");
	expect(s.launchdPlist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
	expect(s.launchdPlist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
	expect(s.launchdPlist).toContain("/h/.houseview/logs/houseviewd.log");
});

test("paths with spaces and specials are quoted and escaped", () => {
	const s = spec({ repo: "/opt/my house&view", home: "/h/a b" });
	expect(s.systemdUnit).toContain(
		`ExecStart=${NODE} ${TSX} "/opt/my house&view/packages/cli/src/main.ts" daemon run\n`,
	);
	expect(s.systemdUnit).toContain('Environment="HOUSEVIEW_HOME=/h/a b"\n');
	expect(s.launchdPlist).toContain(
		"<string>/opt/my house&amp;view/packages/cli/src/main.ts</string>",
	);
	expect(s.launchdPlist).toContain("<string>/h/a b</string>");
});

test("detectPlatform", () => {
	const ok = fakeRun();
	expect(detectPlatform({ platform: "linux", run: ok.run })).toBe("systemd");
	expect(ok.calls).toEqual(["systemctl --user show-environment"]);
	expect(detectPlatform({ platform: "darwin", run: ok.run })).toBe("launchd");
	const bad = fakeRun(() => ({ code: 1, stderr: "no bus" }));
	expect(detectPlatform({ platform: "linux", run: bad.run })).toEqual({
		unsupported: expect.stringContaining("systemd"),
	});
	expect(detectPlatform({ platform: "win32", run: ok.run })).toEqual({
		unsupported: expect.stringContaining("win32"),
	});
});

test("install runs reload and enable in order", async () => {
	const { calls, run } = fakeRun((c) =>
		c === "loginctl" ? { stdout: "Linger=yes\n" } : undefined,
	);
	await installService(base(run));
	expect(calls).toEqual([
		"systemctl --user show-environment",
		"systemctl --user daemon-reload",
		"systemctl --user enable --now houseviewd",
		"loginctl show-user alice -p Linger",
	]);
	const unit = join(userHome, ".config/systemd/user/houseviewd.service");
	expect(readFileSync(unit, "utf8")).toContain(`ExecStart=${EXEC}`);
	expect(readFileSync(unit, "utf8")).toContain(`HOUSEVIEW_HOME=${hvHome}`);
});

test("launchd install bootstraps the plist", async () => {
	const { calls, run } = fakeRun();
	await installService(base(run, { platform: "darwin" }));
	const plist = join(
		userHome,
		"Library/LaunchAgents/com.houseview.daemon.plist",
	);
	expect(existsSync(plist)).toBe(true);
	expect(calls).toEqual([`launchctl bootstrap gui/1000 ${plist}`]);
	expect(existsSync(join(hvHome, "logs"))).toBe(true);
});

test("install stops an unmanaged running daemon first", async () => {
	const { run } = fakeRun((c) =>
		c === "loginctl" ? { stdout: "Linger=yes" } : undefined,
	);
	const order: string[] = [];
	await installService(
		base(
			(c, a) => {
				order.push(`${c} ${a[1] ?? ""}`);
				return run(c, a);
			},
			{
				stopUnmanaged: async () => {
					order.push("rpc-stop");
					return true;
				},
			},
		),
	);
	expect(order.indexOf("rpc-stop")).toBeGreaterThan(-1);
	expect(order.indexOf("rpc-stop")).toBeLessThan(
		order.indexOf("systemctl daemon-reload"),
	);
});

test("refuses without a user service manager and writes nothing", async () => {
	const { calls, run } = fakeRun();
	await expect(
		installService(base(run, { platform: "win32" })),
	).rejects.toThrow(/win32/);
	const bad = fakeRun(() => ({ code: 1, stderr: "Failed to connect to bus" }));
	await expect(installService(base(bad.run))).rejects.toThrow(/systemd/);
	expect(bad.calls).toEqual(["systemctl --user show-environment"]);
	expect(calls).toEqual([]);
	expect(readdirSync(userHome)).toEqual([]);
	expect(existsSync(hvHome)).toBe(false);
});

test("refuses when an existing unit points at another HOUSEVIEW_HOME; --force overwrites", async () => {
	const unit = join(userHome, ".config/systemd/user/houseviewd.service");
	mkdirSync(join(userHome, ".config/systemd/user"), { recursive: true });
	writeFileSync(
		unit,
		"[Service]\nEnvironment=HOUSEVIEW_HOME=/somewhere/else\n",
	);
	const mk = () =>
		fakeRun((c) => (c === "loginctl" ? { stdout: "Linger=yes" } : undefined));
	const a = mk();
	await expect(installService(base(a.run))).rejects.toThrow(
		/\/somewhere\/else/,
	);
	expect(readFileSync(unit, "utf8")).toContain("/somewhere/else");
	expect(a.calls.filter((c) => c.includes("daemon-reload"))).toEqual([]);
	const b = mk();
	await installService(base(b.run, { force: true }));
	expect(readFileSync(unit, "utf8")).toContain(`HOUSEVIEW_HOME=${hvHome}`);
	// same home: no force needed
	const c = mk();
	await installService(base(c.run));
});

test("prints the linger hint when Linger=no", async () => {
	const { run } = fakeRun((c) =>
		c === "loginctl" ? { stdout: "Linger=no\n" } : undefined,
	);
	const lines = await installService(base(run));
	expect(lines).toContain(
		"不登录时也要运行，请执行：loginctl enable-linger alice",
	);
});

test("dry-run writes and runs nothing", async () => {
	const { calls, run } = fakeRun();
	const lines = await installService(base(run, { dryRun: true }));
	expect(calls).toEqual(["systemctl --user show-environment"]);
	expect(readdirSync(userHome)).toEqual([]);
	const text = lines.join("\n");
	expect(text).toContain(`ExecStart=${EXEC}`);
	expect(text).toContain("systemctl --user enable --now houseviewd");
	const u = fakeRun();
	const ul = await uninstallService(base(u.run, { dryRun: true }));
	expect(u.calls).toEqual(["systemctl --user show-environment"]);
	expect(ul.join("\n")).toContain("没有安装");
});

test("uninstall reverses install", async () => {
	const { run } = fakeRun((c) =>
		c === "loginctl" ? { stdout: "Linger=yes" } : undefined,
	);
	await installService(base(run));
	const unit = join(userHome, ".config/systemd/user/houseviewd.service");
	expect(existsSync(unit)).toBe(true);
	const u = fakeRun();
	await uninstallService(base(u.run));
	expect(existsSync(unit)).toBe(false);
	expect(u.calls).toEqual([
		"systemctl --user show-environment",
		"systemctl --user disable --now houseviewd",
		"systemctl --user daemon-reload",
	]);
	const again = fakeRun();
	const lines = await uninstallService(base(again.run));
	expect(lines.join("\n")).toContain("没有安装");
	expect(again.calls).toEqual(["systemctl --user show-environment"]);
});

test("launchd uninstall boots out and removes the plist", async () => {
	await installService(base(fakeRun().run, { platform: "darwin" }));
	const plist = join(
		userHome,
		"Library/LaunchAgents/com.houseview.daemon.plist",
	);
	const u = fakeRun();
	await uninstallService(base(u.run, { platform: "darwin" }));
	expect(existsSync(plist)).toBe(false);
	expect(u.calls).toEqual([`launchctl bootout gui/1000 ${plist}`]);
});

test("tsxCliPath is the stable node_modules path and fails clearly if missing", () => {
	const repo = join(tmp, "repo");
	mkdirSync(join(repo, "node_modules/tsx/dist"), { recursive: true });
	writeFileSync(join(repo, "node_modules/tsx/dist/cli.mjs"), "");
	const p = tsxCliPath(repo);
	expect(p).toBe(join(repo, "node_modules/tsx/dist/cli.mjs"));
	expect(p).not.toContain(".pnpm");
	expect(() => tsxCliPath(join(tmp, "nope"))).toThrow(/pnpm install/);
	// the real checkout resolves to the stable path too
	const real = tsxCliPath(join(__dirname, "..", "..", ".."));
	expect(real).not.toContain(".pnpm");
});
