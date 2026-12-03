import { spawn } from "node:child_process";

export interface Captured {
	code: number | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	aborted: boolean;
}

const MAX_CAPTURE = 32 * 1024 * 1024;
const KILL_GRACE_MS = 2000;

function signalGroup(pid: number, sig: NodeJS.Signals): void {
	try {
		process.kill(-pid, sig);
	} catch {
		// group already gone
	}
}

class Sink {
	private chunks: Buffer[] = [];
	private size = 0;
	push(b: Buffer): void {
		if (this.size >= MAX_CAPTURE) return;
		const keep = b.subarray(0, MAX_CAPTURE - this.size);
		this.chunks.push(keep);
		this.size += keep.length;
	}
	text(): string {
		return Buffer.concat(this.chunks).toString("utf8");
	}
}

/**
 * Runs `cmd` in its own process group and captures its output. On timeout or
 * abort the whole group gets SIGTERM, then SIGKILL 2 s later. Once the direct
 * child exits, any stragglers left in the group are reaped the same way, so
 * nothing it started outlives the call. stdout and stderr keep at most 32 MiB
 * each. Rejects only when the process cannot be started (e.g. ENOENT).
 */
export function spawnCapture(
	cmd: string,
	args: string[],
	o: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		timeoutMs: number;
		signal?: AbortSignal;
		stdin?: string;
	},
): Promise<Captured> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			cwd: o.cwd,
			env: o.env,
			detached: true,
			stdio: [o.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		});
		const out = new Sink();
		const err = new Sink();
		let timedOut = false;
		let aborted = false;
		let killTimer: NodeJS.Timeout | undefined;
		let exited = false;

		const terminate = () => {
			const pid = child.pid;
			if (pid === undefined || killTimer) return;
			signalGroup(pid, "SIGTERM");
			killTimer = setTimeout(() => signalGroup(pid, "SIGKILL"), KILL_GRACE_MS);
			killTimer.unref();
		};
		const timer = setTimeout(() => {
			if (exited) return;
			timedOut = true;
			terminate();
		}, o.timeoutMs);
		const onAbort = () => {
			if (exited) return;
			aborted = true;
			terminate();
		};
		const cleanup = () => {
			clearTimeout(timer);
			// a pending SIGKILL stays armed (unref'd) for stragglers that
			// closed their pipes but ignored SIGTERM
			o.signal?.removeEventListener("abort", onAbort);
		};

		child.stdout?.on("data", (b: Buffer) => out.push(b));
		child.stderr?.on("data", (b: Buffer) => err.push(b));
		if (o.stdin !== undefined && child.stdin) {
			child.stdin.on("error", () => {}); // child may exit before reading
			child.stdin.end(o.stdin);
		}

		child.on("error", (e) => {
			cleanup();
			reject(e);
		});
		child.on("exit", () => {
			exited = true;
			// reap anything the child left behind in its group
			terminate();
		});
		child.on("close", (code) => {
			cleanup();
			resolve({
				code,
				stdout: out.text(),
				stderr: err.text(),
				timedOut,
				aborted,
			});
		});

		if (o.signal?.aborted) onAbort();
		else o.signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * The only parent variables a harness or judge child sees. An allowlist, not
 * a denylist: API keys, SEC_USER_AGENT, FRED_API_KEY, HOUSEVIEW_TOKEN, the
 * parent's own Claude Code session variables and anything added later stay
 * out. Logins keep working because claude and codex read them from files
 * (checked with `claude auth status` / `codex login status` under exactly
 * this env, PROBE.md).
 */
const ENV_ALLOW = new Set([
	// find claude, codex and node (the shim is tsx, `#!/usr/bin/env node`)
	"PATH",
	// logins: claude in ~/.claude, codex in ~/.codex
	"HOME",
	"USER",
	// those login/config dirs when they are moved
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
	// locale and terminal, so output encoding stays UTF-8
	"LANG",
	"TERM",
	// temp files of the CLIs and the shim
	"TMPDIR",
	// the way out to the vendor API on machines that need a proxy
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"NO_PROXY",
	"https_proxy",
	"http_proxy",
	"no_proxy",
	"ALL_PROXY",
	"all_proxy",
	// custom CA bundles (file paths) for networks that intercept TLS: both
	// CLIs read SSL_CERT_*, claude NODE_EXTRA_CA_CERTS, codex its own
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
	"CODEX_CA_CERTIFICATE",
]);
const allowed = (k: string) => ENV_ALLOW.has(k) || k.startsWith("LC_");

/**
 * Env for a harness or judge child: the allowlist above, HOUSEVIEW_HOME set
 * to the case home, and claude's MCP tool timeout. `pass` names extra
 * variables to copy; only tests use it (to steer the fake harnesses).
 */
export function harnessEnv(
	base: NodeJS.ProcessEnv,
	caseHome: string,
	pass: readonly string[] = [],
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [k, v] of Object.entries(base)) {
		if (v !== undefined && (allowed(k) || pass.includes(k))) env[k] = v;
	}
	env.HOUSEVIEW_HOME = caseHome;
	env.MCP_TOOL_TIMEOUT = "360000";
	return env;
}

/** Last `n` lines of `s`, trimmed of a trailing newline. */
export function tailLines(s: string, n = 20): string {
	return s.replace(/\s+$/, "").split("\n").slice(-n).join("\n");
}
