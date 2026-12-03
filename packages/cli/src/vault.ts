import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import {
	DaemonNotRunning,
	ensureLayout,
	RpcError,
	rpc,
	VaultStore,
	vaultPath,
} from "@houseview/core";
import type { VaultStatus } from "@houseview/protocol";
import type { Command } from "commander";
import { readPassphrases } from "./passphrase.js";

type Env = Record<string, string | undefined>;
type Out = (text: string) => void;

/** Argon2id at the production cost can take seconds on a busy machine. */
const KDF_RPC_TIMEOUT_MS = 120_000;
const MIN_PASSPHRASE = 8;

function same(a: Buffer, b: Buffer): boolean {
	return a.length === b.length && timingSafeEqual(a, b);
}

/** RpcError -> plain Error with the daemon's message (it never echoes the passphrase). */
async function call(
	home: string,
	method: string,
	params: object,
): Promise<VaultStatus> {
	try {
		return (await rpc(home, method, params, {
			timeoutMs: KDF_RPC_TIMEOUT_MS,
		})) as VaultStatus;
	} catch (e) {
		if (e instanceof RpcError) throw new Error(e.message);
		throw e;
	}
}

/** `houseview vault init|unlock|lock|status` and the `houseview unlock` shortcut. */
export function registerVault(
	program: Command,
	home: string,
	out: Out,
	env: Env,
): void {
	const vault = program.command("vault").description("本地加密的密码本");

	vault
		.command("init")
		.description("创建 Vault（口令在终端里输入两次）")
		.option("--remember", "在系统钥匙串里记住解锁后的密钥")
		.action(async (o: { remember?: boolean }) => {
			const [a, b] = await readPassphrases(env, [
				"新的 Vault 口令：",
				"再输入一次：",
			]);
			if (!a || !b || !same(a, b)) throw new Error("两次输入的口令不一样");
			if ([...a.toString("utf8")].length < MIN_PASSPHRASE)
				throw new Error(`口令至少 ${MIN_PASSPHRASE} 个字符`);
			b.fill(0);
			const passphrase = a.toString("utf8");
			try {
				await call(home, "vault.init", {
					passphrase,
					remember: o.remember ?? false,
				});
				out("Vault 已创建，已解锁");
			} catch (e) {
				if (!(e instanceof DaemonNotRunning)) throw e;
				// No daemon, so the CLI is the only writer for this one step.
				ensureLayout(home);
				(await VaultStore.create(vaultPath(home), a)).lock();
				out("Vault 已创建；daemon 启动后执行 `houseview unlock` 解锁");
			} finally {
				a.fill(0);
			}
		});

	const unlock = async (o: { remember?: boolean }) => {
		const [a] = await readPassphrases(env, ["Vault 口令："]);
		if (!a) throw new Error("口令不能为空");
		let st: VaultStatus;
		try {
			st = await call(home, "vault.unlock", {
				passphrase: a.toString("utf8"),
				remember: o.remember ?? false,
			});
		} catch (e) {
			if (e instanceof DaemonNotRunning)
				throw new Error("daemon 没在运行；先执行 `houseview daemon start`");
			throw e;
		} finally {
			a.fill(0);
		}
		out(`已解锁（${st.entries ?? 0} 个条目）`);
		if (o.remember && !st.keychain)
			out("这台机器没有可用的钥匙串，daemon 重启后需要再次 unlock");
	};
	for (const cmd of [vault.command("unlock"), program.command("unlock")])
		cmd
			.description("解锁 Vault（口令在终端里输入）")
			.option("--remember", "在系统钥匙串里记住解锁后的密钥")
			.action(unlock);

	vault
		.command("lock")
		.description("锁上 Vault，清掉内存里的密钥")
		.option("--forget", "同时删掉系统钥匙串里记住的密钥")
		.action(async (o: { forget?: boolean }) => {
			await call(home, "vault.lock", { forget: o.forget ?? false });
			out("已锁上");
		});

	vault
		.command("status")
		.description("Vault 是否存在、是否锁着")
		.action(async () => {
			try {
				out(JSON.stringify(await call(home, "vault.status", {}), null, 2));
			} catch (e) {
				if (!(e instanceof DaemonNotRunning)) throw e;
				out(
					JSON.stringify(
						{
							initialized: existsSync(vaultPath(home)),
							locked: true,
							daemon: false,
						},
						null,
						2,
					),
				);
			}
		});
}
