import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type ConnectorSpec, zConnectorSpec } from "@houseview/protocol";

/**
 * An agent-written connector is a bundle of two files, main.py and spec.json,
 * named by the sha256 of both. Layout under <home>/series/connectors/<id>/:
 *   staging/<sha>/{main.py,spec.json,test.json}   every proposed version
 *   current/{main.py,spec.json}                   the confirmed install (read-only)
 *   installs.jsonl                                every confirmed install
 */
export const BUNDLE_FILES = ["main.py", "spec.json"] as const;

/** The code differs from the hash it is filed under, or the files are wrong. */
export class BundleError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BundleError";
	}
}

export interface Bundle {
	spec: ConnectorSpec;
	specText: string;
	code: string;
	sha256: string;
}

/** spec.json as stored: the parsed spec (schema key order), 2-space JSON. */
export function specText(spec: ConnectorSpec): string {
	return `${JSON.stringify(zConnectorSpec.parse(spec), null, 2)}\n`;
}

/** The bundle hash: both files, so a widened domain list is a new version. */
export function bundleSha256(spec: string, code: string): string {
	return createHash("sha256")
		.update("houseview-connector-v1\0")
		.update(spec)
		.update("\0")
		.update(code)
		.digest("hex");
}

export function connectorDir(home: string, id: string): string {
	return join(home, "series", "connectors", id);
}
export function stagingDir(home: string, id: string, sha: string): string {
	return join(connectorDir(home, id), "staging", sha);
}
export function currentDir(home: string, id: string): string {
	return join(connectorDir(home, id), "current");
}

/** Write a staged version; `created` is false when that exact bundle exists. */
export function writeStaging(
	home: string,
	spec: ConnectorSpec,
	code: string,
): { sha256: string; dir: string; created: boolean } {
	const text = specText(spec);
	const sha = bundleSha256(text, code);
	const dir = stagingDir(home, spec.id, sha);
	if (existsSync(dir)) {
		try {
			readBundle(dir, sha);
			return { sha256: sha, dir, created: false };
		} catch {
			// a damaged copy: replace it below
			makeWritable(dir);
			rmSync(dir, { recursive: true, force: true });
		}
	}
	const parent = join(connectorDir(home, spec.id), "staging");
	mkdirSync(parent, { recursive: true });
	const tmp = join(parent, `.tmp-${randomBytes(6).toString("hex")}`);
	mkdirSync(tmp);
	writeFileSync(join(tmp, "main.py"), code);
	writeFileSync(join(tmp, "spec.json"), text);
	renameSync(tmp, dir);
	return { sha256: sha, dir, created: true };
}

/**
 * Read main.py and spec.json from `dir` and check they hash to `sha`.
 * `exact`: no other entries may sit beside them (the installed copy).
 */
export function readBundle(
	dir: string,
	sha: string,
	o: { exact?: boolean } = {},
): Bundle {
	if (!existsSync(dir)) throw new BundleError("没有这个版本");
	if (o.exact) {
		const extra = readdirSync(dir).filter(
			(n) => !(BUNDLE_FILES as readonly string[]).includes(n),
		);
		if (extra.length > 0)
			throw new BundleError(`目录里多了 ${extra.length} 个文件`);
	}
	let code: string;
	let text: string;
	try {
		for (const f of BUNDLE_FILES)
			if (!statSync(join(dir, f)).isFile())
				throw new BundleError(`${f} 不是普通文件`);
		code = readFileSync(join(dir, "main.py"), "utf8");
		text = readFileSync(join(dir, "spec.json"), "utf8");
	} catch (e) {
		if (e instanceof BundleError) throw e;
		throw new BundleError("缺少 main.py 或 spec.json");
	}
	if (bundleSha256(text, code) !== sha)
		throw new BundleError("文件内容和它的哈希对不上");
	const parsed = zConnectorSpec.safeParse(
		(() => {
			try {
				return JSON.parse(text);
			} catch {
				return null;
			}
		})(),
	);
	if (!parsed.success) throw new BundleError("spec.json 校验不过");
	return { spec: parsed.data, specText: text, code, sha256: sha };
}

/** Write `b` as `dir` (replacing it), files 0444 and the directory 0555. */
export function writeReadOnly(dir: string, b: Bundle): void {
	const tmp = `${dir}.tmp-${randomBytes(6).toString("hex")}`;
	mkdirSync(tmp, { recursive: true });
	writeFileSync(join(tmp, "main.py"), b.code);
	writeFileSync(join(tmp, "spec.json"), b.specText);
	for (const f of BUNDLE_FILES) chmodSync(join(tmp, f), 0o444);
	chmodSync(tmp, 0o555);
	let old: string | undefined;
	if (existsSync(dir)) {
		old = `${dir}.old-${randomBytes(6).toString("hex")}`;
		renameSync(dir, old);
	}
	renameSync(tmp, dir);
	if (old !== undefined) removeTree(old);
}

function makeWritable(p: string): void {
	const st = statSync(p, { throwIfNoEntry: false });
	if (st === undefined) return;
	if (st.isDirectory()) {
		chmodSync(p, 0o755);
		for (const n of readdirSync(p)) makeWritable(join(p, n));
	}
}

/** rm -rf that also works on the read-only install. */
export function removeTree(p: string): void {
	makeWritable(p);
	rmSync(p, { recursive: true, force: true });
}
