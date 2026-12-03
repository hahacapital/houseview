import { spawnSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	lstatSync,
	readFileSync,
	readlinkSync,
	realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findDataEngineDir, sanitizedEnv } from "../dataengine/supervisor.js";
import { houseviewHome } from "../paths.js";

/** Agent-written code cannot run here (not Linux, no bwrap, no user namespaces). */
export class SandboxUnavailable extends Error {
	constructor(readonly reason: string) {
		super(`沙箱不可用：${reason}`);
		this.name = "SandboxUnavailable";
	}
}

/** The DataEngine's uv interpreter, as real paths (no symlinks). */
export interface PythonRuntime {
	exe: string;
	/** sys.base_prefix: the directory tree the interpreter needs, bound read-only. */
	prefix: string;
	/** Where this interpreter's OpenSSL looks for its CA bundle (e.g. /etc/ssl/cert.pem). */
	cafile: string | null;
}

/** A top-level host path such as /lib64: a symlink (recreated) or a real directory (bound). */
export interface RootLink {
	path: string;
	symlink?: string;
}

export interface BwrapFeatures {
	/** `--size` before `--tmpfs` caps the tmpfs. */
	size: boolean;
	/** `--disable-userns` stops the sandbox from creating nested user namespaces. */
	disableUserns: boolean;
}

export interface BwrapLayout {
	python: PythonRuntime;
	codeDir: string;
	bootstrapPath: string;
	proxySocket: string;
	/** Host CA bundle bound at `python.cafile`, or null. */
	caBundle: string | null;
	rootLinks: RootLink[];
	features: BwrapFeatures;
	memMb: number;
	tmpMb: number;
}

export const BOOTSTRAP_PATH = fileURLToPath(
	new URL("./bootstrap.py", import.meta.url),
);
/** Inside the sandbox. */
export const SANDBOX = {
	code: "/code",
	bootstrap: "/hv/bootstrap.py",
	proxySocket: "/hv/proxy.sock",
	proxyUrl: "http://127.0.0.1:3128",
} as const;

const ROOT_LINK_PATHS = ["/bin", "/sbin", "/lib", "/lib64"];

function isExecutable(p: string): boolean {
	try {
		accessSync(p, constants.X_OK);
		return !lstatSync(p).isDirectory();
	} catch {
		return false;
	}
}

function findOnPath(name: string, pathEnv: string): string | null {
	for (const dir of pathEnv.split(delimiter)) {
		if (dir === "" || !isAbsolute(dir)) continue;
		const p = join(dir, name);
		if (isExecutable(p)) return p;
	}
	return null;
}

function readUserNamespaces(): number {
	try {
		return Number(readFileSync("/proc/sys/user/max_user_namespaces", "utf8"));
	} catch {
		return 0;
	}
}

export type Availability =
	| { ok: true; bwrap: string }
	| { ok: false; reason: string };

export interface AvailabilitySeams {
	platform?: NodeJS.Platform;
	pathEnv?: string;
	userNamespaces?: () => number;
}

/** Whether agent-written connectors can run on this machine, and with which bwrap. */
export function sandboxAvailability(s: AvailabilitySeams = {}): Availability {
	const platform = s.platform ?? process.platform;
	if (platform !== "linux")
		return {
			ok: false,
			reason: `只在 Linux 上用 bubblewrap 运行 agent 写的连接器（当前是 ${platform}）`,
		};
	const bwrap = findOnPath("bwrap", s.pathEnv ?? process.env.PATH ?? "");
	if (bwrap === null)
		return {
			ok: false,
			reason:
				"找不到 bwrap，请先安装 bubblewrap（如 `sudo dnf install -y bubblewrap`）",
		};
	const userns = (s.userNamespaces ?? readUserNamespaces)();
	if (!(userns > 0))
		return {
			ok: false,
			reason:
				"/proc/sys/user/max_user_namespaces 为 0，bwrap 无法创建用户命名空间",
		};
	return { ok: true, bwrap };
}

const featureCache = new Map<string, BwrapFeatures>();

/** Probe `bwrap --help` once per binary for options that older versions lack. */
export function bwrapFeatures(bwrap: string): BwrapFeatures {
	const cached = featureCache.get(bwrap);
	if (cached) return cached;
	const r = spawnSync(bwrap, ["--help"], {
		encoding: "utf8",
		env: {},
		timeout: 10_000,
	});
	const help = `${r.stdout ?? ""}${r.stderr ?? ""}`;
	const f = {
		size: /^\s*--size\b/m.test(help),
		disableUserns: /^\s*--disable-userns\b/m.test(help),
	};
	featureCache.set(bwrap, f);
	return f;
}

/** /bin, /sbin, /lib, /lib64 as they are on this host (merged-/usr hosts have symlinks). */
export function hostRootLinks(): RootLink[] {
	const out: RootLink[] = [];
	for (const path of ROOT_LINK_PATHS) {
		try {
			const st = lstatSync(path);
			if (st.isSymbolicLink()) out.push({ path, symlink: readlinkSync(path) });
			else if (st.isDirectory()) out.push({ path });
		} catch {
			// absent on this host
		}
	}
	return out;
}

const CA_CANDIDATES = [
	"/etc/ssl/cert.pem",
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
];

/** The host's public CA bundle (a real file path), for HTTPS inside the sandbox. */
export function hostCaBundle(python: PythonRuntime): string | null {
	for (const p of [python.cafile, ...CA_CANDIDATES]) {
		if (!p) continue;
		try {
			const real = realpathSync(p);
			if (lstatSync(real).isFile()) return real;
		} catch {
			// try the next one
		}
	}
	return null;
}

function isWithin(child: string, parent: string): boolean {
	return (
		child === parent ||
		child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)
	);
}

/**
 * A host path we are about to expose must be absolute, at least two levels deep,
 * and must not contain the user's home or the Houseview data directory.
 */
function assertExposable(path: string, what: string): void {
	if (
		!isAbsolute(path) ||
		normalize(path) !== path.replace(/\/+$/, "") ||
		path === "/"
	)
		throw new Error(`沙箱拒绝挂载${what}：${path} 不是规范的绝对路径`);
	if (path.split(sep).filter(Boolean).length < 2)
		throw new Error(`沙箱拒绝挂载${what}：${path} 层级太浅`);
	for (const secret of [homedir(), houseviewHome()]) {
		if (isWithin(normalize(secret), path))
			throw new Error(`沙箱拒绝挂载${what}：${path} 包含 ${secret}`);
	}
}

/** The bwrap argv (everything after `bwrap`). Pure: all host facts come in `l`. */
export function buildBwrapArgs(l: BwrapLayout): string[] {
	// A runtime under /usr is already visible through the /usr bind.
	if (!isWithin(l.python.prefix, "/usr"))
		assertExposable(l.python.prefix, " Python 运行时");
	if (!isWithin(l.python.exe, l.python.prefix))
		throw new Error(
			`沙箱拒绝运行：解释器 ${l.python.exe} 不在 ${l.python.prefix} 里`,
		);
	assertExposable(l.codeDir, "连接器代码目录");

	const a: string[] = ["--unshare-all", "--unshare-user"];
	if (l.features.disableUserns) a.push("--disable-userns");
	a.push(
		"--die-with-parent",
		"--new-session",
		"--clearenv",
		"--cap-drop",
		"ALL",
	);

	a.push("--ro-bind", "/usr", "/usr");
	for (const link of l.rootLinks) {
		if (link.symlink !== undefined)
			a.push("--symlink", link.symlink, link.path);
		else a.push("--ro-bind", link.path, link.path);
	}
	if (!isWithin(l.python.prefix, "/usr"))
		a.push("--ro-bind", l.python.prefix, l.python.prefix);
	if (
		l.caBundle !== null &&
		l.python.cafile !== null &&
		!isWithin(l.python.cafile, "/usr")
	)
		a.push("--ro-bind", l.caBundle, l.python.cafile);
	a.push("--ro-bind", l.codeDir, SANDBOX.code);
	a.push("--ro-bind", l.bootstrapPath, SANDBOX.bootstrap);
	a.push("--bind", l.proxySocket, SANDBOX.proxySocket);

	if (l.features.size) a.push("--size", String(l.tmpMb * 1024 * 1024));
	a.push("--tmpfs", "/tmp");
	a.push("--proc", "/proc", "--dev", "/dev");
	a.push("--remount-ro", "/");
	a.push("--chdir", "/tmp");
	a.push("--setenv", "HTTPS_PROXY", SANDBOX.proxyUrl);
	a.push("--setenv", "PATH", "/usr/bin:/bin");
	a.push("--setenv", "LANG", "C.UTF-8");

	a.push(
		"--",
		l.python.exe,
		"-I",
		"-S",
		"-B",
		"-X",
		"utf8",
		SANDBOX.bootstrap,
		"--mem-mb",
		String(l.memMb),
	);
	return a;
}

const RUNTIME_PROBE = [
	"import json, os, ssl, sys",
	"p = ssl.get_default_verify_paths()",
	"print(json.dumps({'exe': os.path.realpath(sys.executable),",
	" 'prefix': os.path.realpath(sys.base_prefix), 'cafile': p.openssl_cafile}))",
].join("\n");

/**
 * The DataEngine's uv-managed interpreter (`uv python find --project dataengine`),
 * resolved to real paths. The daemon calls this once at startup. The base
 * interpreter is used, not the project venv: connectors get the standard library only.
 */
export function resolvePythonRuntime(
	o: { dataengineDir?: string; uv?: string; env?: NodeJS.ProcessEnv } = {},
): PythonRuntime {
	const env = sanitizedEnv(o.env ?? process.env);
	const found = spawnSync(
		o.uv ?? "uv",
		["python", "find", "--project", o.dataengineDir ?? findDataEngineDir()],
		{ encoding: "utf8", env, timeout: 30_000 },
	);
	const exe = found.stdout?.trim() ?? "";
	if (found.status !== 0 || exe === "")
		throw new Error(
			`找不到 DataEngine 的 Python（uv python find 失败）：${(found.stderr ?? String(found.error ?? "")).trim().slice(0, 300)}`,
		);
	const probe = spawnSync(exe, ["-I", "-S", "-c", RUNTIME_PROBE], {
		encoding: "utf8",
		env: {},
		timeout: 30_000,
	});
	if (probe.status !== 0)
		throw new Error(
			`无法检查 Python 运行时 ${exe}：${(probe.stderr ?? "").trim().slice(0, 300)}`,
		);
	const r = JSON.parse(probe.stdout) as {
		exe: string;
		prefix: string;
		cafile: string | null;
	};
	if (!existsSync(r.exe)) throw new Error(`Python 运行时 ${r.exe} 不存在`);
	return { exe: r.exe, prefix: r.prefix, cafile: r.cafile || null };
}
