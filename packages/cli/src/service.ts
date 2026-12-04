import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { writeInstallMarker } from "@houseview/core";

export type ServicePlatform = "systemd" | "launchd";
export type Runner = (
	cmd: string,
	args: string[],
) => { code: number; stdout: string; stderr: string };

/** The real Runner: never throws, a missing binary is code 127. */
export const realRunner: Runner = (cmd, args) => {
	const r = spawnSync(cmd, args, { encoding: "utf8" });
	return {
		code: r.status ?? (r.error ? 127 : 1),
		stdout: r.stdout ?? "",
		stderr: r.stderr ?? (r.error ? r.error.message : ""),
	};
};

const UNIT = "houseviewd";
const LABEL = "com.houseview.daemon";

export function detectPlatform(o: {
	platform: NodeJS.Platform;
	run: Runner;
	uid: number;
}): ServicePlatform | { unsupported: string } {
	if (o.platform === "darwin") {
		// Read-only: without a GUI login session (e.g. over SSH) bootstrap fails.
		const r = o.run("launchctl", ["print", `gui/${o.uid}`]);
		if (r.code === 0) return "launchd";
		return {
			unsupported: `没有可用的 launchd 图形会话（launchctl print gui/${o.uid} 失败：${r.stderr.trim() || `退出码 ${r.code}`}）。只通过 SSH 登录、没有在这台 Mac 上登录图形界面时装不了；请在这台 Mac 上登录后再运行，或改用 houseview daemon start 手动启动`,
		};
	}
	if (o.platform === "linux") {
		const r = o.run("systemctl", ["--user", "show-environment"]);
		if (r.code === 0) return "systemd";
		return {
			unsupported: `没有可用的 systemd 用户服务管理器（systemctl --user show-environment 失败：${r.stderr.trim() || `退出码 ${r.code}`}）。请改用 houseview daemon start 手动启动`,
		};
	}
	return {
		unsupported: `不支持的平台 ${o.platform}：只支持 Linux（systemd 用户服务）和 macOS（launchd）。请改用 houseview daemon start 手动启动`,
	};
}

/** systemd word quoting: quote when needed; escape \ " and the % $ specifiers. */
function sdQuote(s: string): string {
	const esc = s
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/%/g, "%%")
		.replace(/\$/g, "$$$$");
	return /[\s"';]/.test(s) || esc !== s ? `"${esc}"` : s;
}

/** systemd Environment= quoting: no $ expansion there, only % specifiers. */
function sdEnvQuote(s: string): string {
	const esc = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
	return /[\s"';]/.test(s) || esc !== s ? `"${esc}"` : s;
}

const DEFAULT_PATH = ["/usr/local/bin", "/usr/bin", "/bin"].join(delimiter);

/**
 * The PATH the service runs with: the install-time PATH (deduped, empty and
 * relative entries dropped), with the directories of node and uv put first
 * when missing. systemd/launchd otherwise give a minimal PATH without
 * ~/.local/bin, and the daemon starts DataEngine through `uv`.
 */
export function servicePath(o: {
	envPath: string | undefined;
	node: string;
	uv?: string;
}): string {
	const dirs = (o.envPath || DEFAULT_PATH)
		.split(delimiter)
		.filter((d) => d !== "" && isAbsolute(d));
	const tools = [dirname(o.node), ...(o.uv ? [dirname(o.uv)] : [])].filter(
		(d) => !dirs.includes(d),
	);
	return [...new Set([...tools, ...dirs])].join(delimiter);
}

/** The first executable `cmd` on `envPath`, if any. */
export function findOnPath(
	cmd: string,
	envPath: string | undefined,
): string | undefined {
	for (const d of (envPath ?? "").split(delimiter)) {
		if (!d || !isAbsolute(d)) continue;
		const p = join(d, cmd);
		try {
			if (!statSync(p).isFile()) continue;
			accessSync(p, constants.X_OK);
			return p;
		} catch {
			/* not here */
		}
	}
	return undefined;
}

const xml = (s: string) =>
	s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
const unxml = (s: string) =>
	s
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&");

export function serviceSpec(o: {
	/** HOUSEVIEW_HOME, absolute. */
	home: string;
	/** The user's home directory (where the unit/plist go). */
	userHome: string;
	node: string;
	repo: string;
	/** tsx's real CLI module (a .mjs), run by `node`. */
	tsxCli: string;
	user: string;
	/** PATH for the service (see servicePath). */
	path: string;
}): {
	systemdUnit: string;
	launchdPlist: string;
	unitPath: string;
	plistPath: string;
} {
	const argv = [
		o.node,
		o.tsxCli,
		`${o.repo}/packages/cli/src/main.ts`,
		"daemon",
		"run",
	];
	const log = `${o.home}/logs/houseviewd.log`;
	const systemdUnit = `[Unit]
Description=Houseview daemon (houseviewd)

[Service]
ExecStart=${argv.map(sdQuote).join(" ")}
Environment=${sdEnvQuote(`HOUSEVIEW_HOME=${o.home}`)}
Environment=${sdEnvQuote(`PATH=${o.path}`)}
Restart=on-failure

[Install]
WantedBy=default.target
`;
	const launchdPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
${argv.map((a) => `\t\t<string>${xml(a)}</string>`).join("\n")}
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOUSEVIEW_HOME</key>
		<string>${xml(o.home)}</string>
		<key>PATH</key>
		<string>${xml(o.path)}</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>StandardOutPath</key>
	<string>${xml(log)}</string>
	<key>StandardErrorPath</key>
	<string>${xml(log)}</string>
</dict>
</plist>
`;
	return {
		systemdUnit,
		launchdPlist,
		unitPath: serviceFile("systemd", o.userHome),
		plistPath: serviceFile("launchd", o.userHome),
	};
}

export type ServiceOpts = {
	platform: NodeJS.Platform;
	userHome: string;
	/** Resolved HOUSEVIEW_HOME, absolute. */
	hvHome: string;
	node: string;
	repo: string;
	/** tsx's CLI module; defaults to tsxCliPath(repo), resolved only by install. */
	tsxCli?: string;
	user: string;
	uid: number;
	/** The install-time PATH (process.env.PATH). */
	envPath: string | undefined;
	run: Runner;
	force?: boolean;
	dryRun?: boolean;
	/** Stops a daemon running outside the service manager; true if one was stopped. */
	stopUnmanaged?: () => Promise<boolean>;
};

function platform(o: ServiceOpts): ServicePlatform {
	const p = detectPlatform({ platform: o.platform, run: o.run, uid: o.uid });
	if (typeof p !== "string") throw new Error(p.unsupported);
	return p;
}

function serviceFile(p: ServicePlatform, userHome: string): string {
	return p === "systemd"
		? join(userHome, ".config", "systemd", "user", `${UNIT}.service`)
		: join(userHome, "Library", "LaunchAgents", `${LABEL}.plist`);
}

/** mkdir -p that remembers what it created, so a rollback can remove it. */
function mkdirTracked(dir: string, made: string[]): void {
	const first = mkdirSync(dir, { recursive: true });
	if (first === undefined) return;
	for (let d = dir; d.startsWith(first); d = dirname(d)) {
		made.push(d);
		if (d === first) break;
	}
}

/** The HOUSEVIEW_HOME an installed unit/plist points at, if it can be read. */
function installedHome(p: ServicePlatform, text: string): string | undefined {
	if (p === "systemd") {
		const m = /^Environment="?HOUSEVIEW_HOME=([^"\n]*)"?\s*$/m.exec(text);
		return m?.[1]?.replace(/\\(["\\])/g, "$1").replace(/%%/g, "%");
	}
	const m = /<key>HOUSEVIEW_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
	return m?.[1] === undefined ? undefined : unxml(m[1]);
}

export async function installService(o: ServiceOpts): Promise<string[]> {
	const p = platform(o);
	const file = serviceFile(p, o.userHome);
	const uv = findOnPath("uv", o.envPath);
	const spec = serviceSpec({
		home: o.hvHome,
		userHome: o.userHome,
		node: o.node,
		repo: o.repo,
		tsxCli: o.tsxCli ?? tsxCliPath(o.repo),
		user: o.user,
		path: servicePath({ envPath: o.envPath, node: o.node, uv }),
	});
	const body = p === "systemd" ? spec.systemdUnit : spec.launchdPlist;
	const out: string[] = [];
	const cmds: [string, string[]][] =
		p === "systemd"
			? [
					["systemctl", ["--user", "daemon-reload"]],
					["systemctl", ["--user", "enable", "--now", UNIT]],
				]
			: [["launchctl", ["bootstrap", `gui/${o.uid}`, file]]];

	const existing = existsSync(file) ? readFileSync(file, "utf8") : undefined;
	if (existing !== undefined) {
		const other = installedHome(p, existing);
		if (other !== o.hvHome && !o.force) {
			throw new Error(
				`${file} 已存在，指向 HOUSEVIEW_HOME=${other ?? "（无法读取）"}，与当前的 ${o.hvHome} 不同。加 --force 覆盖`,
			);
		}
	}
	if (!uv) {
		out.push(
			"警告：当前 PATH 上找不到 uv。后台服务靠 uv 启动 DataEngine，没有它回测会失败。请先安装 uv（https://docs.astral.sh/uv/），再重新运行 houseview daemon install",
		);
	}

	// Sync the engine's Python environment now, so the daemon starts it offline.
	const de = join(o.repo, "dataengine");
	const sync: [string, string[]] | undefined = uv
		? [uv, ["sync", "--frozen", "--quiet", "--project", de]]
		: undefined;

	if (o.dryRun) {
		out.push(`（dry-run，不写文件也不执行命令）`);
		if (sync) out.push(`执行：${[sync[0], ...sync[1]].join(" ")}`);
		out.push(`写入 ${file}：`, body);
		for (const [c, a] of cmds) out.push(`执行：${[c, ...a].join(" ")}`);
		return out;
	}

	if (sync) {
		// Before anything is stopped or written: a failure leaves the old setup running.
		const r = o.run(sync[0], sync[1]);
		if (r.code !== 0)
			throw new Error(
				`DataEngine 依赖同步失败（退出码 ${r.code}）：${r.stderr.trim()}。没有改动任何东西`,
			);
		out.push("已同步 DataEngine 依赖");
		try {
			writeInstallMarker(o.hvHome, de);
		} catch {
			out.push(
				"警告：没能写 runtime/.installed，DataEngine 会在每次启动时联网同步",
			);
		}
	}

	if (existing !== undefined) {
		// A previously installed service owns the daemon; stop it by the manager.
		if (p === "systemd") o.run("systemctl", ["--user", "stop", UNIT]);
		else o.run("launchctl", ["bootout", `gui/${o.uid}`, file]);
	}
	if (o.stopUnmanaged && (await o.stopUnmanaged())) {
		out.push("已停掉不归服务管的后台服务");
	}
	const made: string[] = [];
	mkdirTracked(dirname(file), made);
	mkdirTracked(join(o.hvHome, "logs"), made);
	writeFileSync(file, body);
	out.push(`已写入 ${file}`);
	for (const [c, a] of cmds) {
		const r = o.run(c, a);
		if (r.code !== 0) {
			const what = `${[c, ...a].join(" ")} 失败（退出码 ${r.code}）：${r.stderr.trim()}`;
			throw new Error(`${what}。${rollback(o, p, file, existing, made)}`);
		}
		out.push(`已执行：${[c, ...a].join(" ")}`);
	}
	if (p === "systemd") {
		const r = o.run("loginctl", ["show-user", o.user, "-p", "Linger"]);
		if (/^Linger=no\s*$/m.test(r.stdout)) {
			out.push(`不登录时也要运行，请执行：loginctl enable-linger ${o.user}`);
		}
	}
	return out;
}

/** Undo a failed install: put back the previous file, or remove the new one. */
function rollback(
	o: ServiceOpts,
	p: ServicePlatform,
	file: string,
	previous: string | undefined,
	made: string[],
): string {
	if (previous !== undefined) {
		writeFileSync(file, previous);
		if (p === "systemd") o.run("systemctl", ["--user", "daemon-reload"]);
		return `已恢复原来的 ${file}（原来的服务已停止，可以运行 houseview daemon start 手动启动）`;
	}
	// enable --now may have enabled the unit before the start failed.
	if (p === "systemd") o.run("systemctl", ["--user", "disable", UNIT]);
	rmSync(file, { force: true });
	for (const d of made) {
		try {
			rmdirSync(d); // only if still empty
		} catch {
			/* not empty: leave it */
		}
	}
	if (p === "systemd") o.run("systemctl", ["--user", "daemon-reload"]);
	return `已删除刚写入的 ${file}，什么都没留下`;
}

export async function uninstallService(o: ServiceOpts): Promise<string[]> {
	const p = platform(o);
	const file = serviceFile(p, o.userHome);
	if (!existsSync(file)) return [`没有安装（${file} 不存在）`];
	const cmds: [string, string[]][] =
		p === "systemd"
			? [["systemctl", ["--user", "disable", "--now", UNIT]]]
			: [["launchctl", ["bootout", `gui/${o.uid}`, file]]];
	const after: [string, string[]][] =
		p === "systemd" ? [["systemctl", ["--user", "daemon-reload"]]] : [];
	if (o.dryRun) {
		return [
			"（dry-run，不删文件也不执行命令）",
			...cmds.map(([c, a]) => `执行：${[c, ...a].join(" ")}`),
			`删除 ${file}`,
			...after.map(([c, a]) => `执行：${[c, ...a].join(" ")}`),
		];
	}
	const out: string[] = [];
	for (const [c, a] of cmds) {
		const r = o.run(c, a);
		// Not loaded / already stopped is fine; the file still has to go.
		out.push(
			r.code === 0
				? `已执行：${[c, ...a].join(" ")}`
				: `${[c, ...a].join(" ")} 返回 ${r.code}，继续：${r.stderr.trim()}`,
		);
	}
	rmSync(file);
	out.push(`已删除 ${file}`);
	for (const [c, a] of after) {
		o.run(c, a);
		out.push(`已执行：${[c, ...a].join(" ")}`);
	}
	return out;
}

/**
 * tsx's CLI module under the repo root. Built from the stable
 * node_modules/tsx symlink, not the version-pinned .pnpm realpath, so a tsx
 * upgrade does not break an installed unit.
 */
export function tsxCliPath(repo: string): string {
	const p = join(repo, "node_modules", "tsx", "dist", "cli.mjs");
	if (!existsSync(p)) {
		throw new Error(`找不到 ${p}；请先在仓库根目录运行 pnpm install`);
	}
	return p;
}
