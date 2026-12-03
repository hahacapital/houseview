import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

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
}): ServicePlatform | { unsupported: string } {
	if (o.platform === "darwin") return "launchd";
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
Environment=${sdQuote(`HOUSEVIEW_HOME=${o.home}`)}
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
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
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
		unitPath: join(o.userHome, ".config", "systemd", "user", `${UNIT}.service`),
		plistPath: join(o.userHome, "Library", "LaunchAgents", `${LABEL}.plist`),
	};
}

export type ServiceOpts = {
	platform: NodeJS.Platform;
	userHome: string;
	/** Resolved HOUSEVIEW_HOME, absolute. */
	hvHome: string;
	node: string;
	repo: string;
	tsxCli: string;
	user: string;
	uid: number;
	run: Runner;
	force?: boolean;
	dryRun?: boolean;
	/** Stops a daemon running outside the service manager; true if one was stopped. */
	stopUnmanaged?: () => Promise<boolean>;
};

function setup(o: ServiceOpts) {
	const p = detectPlatform({ platform: o.platform, run: o.run });
	if (typeof p !== "string") throw new Error(p.unsupported);
	const spec = serviceSpec({
		home: o.hvHome,
		userHome: o.userHome,
		node: o.node,
		repo: o.repo,
		tsxCli: o.tsxCli,
		user: o.user,
	});
	const file = p === "systemd" ? spec.unitPath : spec.plistPath;
	const body = p === "systemd" ? spec.systemdUnit : spec.launchdPlist;
	return { p, file, body };
}

/** The HOUSEVIEW_HOME an installed unit/plist points at, if it can be read. */
function installedHome(p: ServicePlatform, text: string): string | undefined {
	if (p === "systemd") {
		const m = /^Environment="?HOUSEVIEW_HOME=([^"\n]*)"?\s*$/m.exec(text);
		return m?.[1]
			?.replace(/\\(["\\])/g, "$1")
			.replace(/%%/g, "%")
			.replace(/\$\$/g, "$");
	}
	const m = /<key>HOUSEVIEW_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
	return m?.[1] === undefined ? undefined : unxml(m[1]);
}

export async function installService(o: ServiceOpts): Promise<string[]> {
	const { p, file, body } = setup(o);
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

	if (o.dryRun) {
		out.push(`（dry-run，不写文件也不执行命令）`, `写入 ${file}：`, body);
		for (const [c, a] of cmds) out.push(`执行：${[c, ...a].join(" ")}`);
		return out;
	}

	if (existing !== undefined) {
		// A previously installed service owns the daemon; stop it by the manager.
		if (p === "systemd") o.run("systemctl", ["--user", "stop", UNIT]);
		else o.run("launchctl", ["bootout", `gui/${o.uid}`, file]);
	}
	if (o.stopUnmanaged && (await o.stopUnmanaged())) {
		out.push("已停掉不归服务管的后台服务");
	}
	mkdirSync(dirname(file), { recursive: true });
	mkdirSync(join(o.hvHome, "logs"), { recursive: true });
	writeFileSync(file, body);
	out.push(`已写入 ${file}`);
	for (const [c, a] of cmds) {
		const r = o.run(c, a);
		if (r.code !== 0) {
			throw new Error(
				`${[c, ...a].join(" ")} 失败（退出码 ${r.code}）：${r.stderr.trim()}`,
			);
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

export async function uninstallService(o: ServiceOpts): Promise<string[]> {
	const { p, file } = setup(o);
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
