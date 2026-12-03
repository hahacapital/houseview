import { readFileSync } from "node:fs";

type Env = Record<string, string | undefined>;

/**
 * Reads passphrases without echo from the controlling terminal. Never from argv
 * or an environment variable's value, so nothing shows in /proc/<pid>/cmdline
 * or /proc/<pid>/environ. The one test seam is HOUSEVIEW_PASSPHRASE_FD: the
 * number of an already-open descriptor to read one line per prompt from.
 */
export async function readPassphrases(
	env: Env,
	prompts: string[],
): Promise<Buffer[]> {
	const fdVar = env.HOUSEVIEW_PASSPHRASE_FD;
	if (fdVar !== undefined && fdVar !== "") {
		if (!/^\d+$/.test(fdVar))
			throw new Error("HOUSEVIEW_PASSPHRASE_FD must be a descriptor number");
		const all = readFileSync(Number(fdVar));
		const lines: Buffer[] = [];
		let start = 0;
		for (let i = 0; i < prompts.length; i++) {
			let nl = all.indexOf(0x0a, start);
			if (nl < 0) nl = all.length;
			let end = nl;
			if (end > start && all[end - 1] === 0x0d) end--;
			lines.push(Buffer.from(all.subarray(start, end)));
			start = nl + 1;
		}
		all.fill(0);
		return lines.map(nonEmpty);
	}
	const stdin = process.stdin;
	if (!stdin.isTTY)
		throw new Error("口令只能在终端里输入（不接受管道和命令行参数）");
	const out: Buffer[] = [];
	for (const p of prompts) out.push(nonEmpty(await readHidden(p)));
	return out;
}

function nonEmpty(b: Buffer): Buffer {
	if (b.length === 0) throw new Error("口令不能为空");
	return b;
}

/** One line from the TTY in raw mode, echoing nothing. Ctrl-C / Ctrl-D cancel. */
function readHidden(prompt: string): Promise<Buffer> {
	const stdin = process.stdin;
	process.stderr.write(prompt);
	return new Promise<Buffer>((resolve, reject) => {
		const bytes: number[] = [];
		const finish = (err?: Error) => {
			stdin.off("data", onData);
			stdin.setRawMode(false);
			stdin.pause();
			process.stderr.write("\n");
			if (err) {
				bytes.fill(0);
				reject(err);
			} else {
				const b = Buffer.from(bytes);
				bytes.fill(0);
				resolve(b);
			}
		};
		const onData = (chunk: Buffer) => {
			for (const c of chunk) {
				if (c === 0x03 || (c === 0x04 && bytes.length === 0))
					return finish(new Error("已取消"));
				if (c === 0x0d || c === 0x0a) return finish();
				if (c === 0x7f || c === 0x08) {
					// Drop one UTF-8 character: continuation bytes, then the lead byte.
					while (bytes.length > 0 && ((bytes.at(-1) ?? 0) & 0xc0) === 0x80)
						bytes.pop();
					bytes.pop();
					continue;
				}
				bytes.push(c);
			}
			chunk.fill(0);
		};
		stdin.setRawMode(true);
		stdin.resume();
		stdin.on("data", onData);
	});
}
