import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { exportSnapshot, scenarioPath } from "@houseview/core";
import { type Manifest, zManifest } from "@houseview/protocol";
import type { ScenarioDef } from "./cases.js";

/** A snapshot that is missing or no longer matches its manifest. */
export class SnapshotError extends Error {}

const sha256 = (b: Buffer | string): string =>
	createHash("sha256").update(b).digest("hex");

const byKey = <T>(o: Record<string, T>): Record<string, T> =>
	Object.fromEntries(
		Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	);

/** First 16 hex chars of sha256 over the manifest's file map, keys sorted. */
export function snapshotId(m: Manifest): string {
	return sha256(JSON.stringify(byKey(m.files))).slice(0, 16);
}

const snapshotDir = (dataDir: string, name: string) =>
	join(dataDir, "snapshots", name);
const committedManifest = (evalsDir: string, name: string) =>
	join(evalsDir, "scenarios", name, "manifest.json");

/**
 * Exports the scenario's snapshot to <dataDir>/snapshots/<name> and records
 * its manifest in <evalsDir>/scenarios/<name>/manifest.json. An existing
 * output directory is replaced only if it holds a manifest.json (i.e. was
 * built by us); anything else there is left alone.
 */
export async function buildScenario(
	def: ScenarioDef,
	o: { sourceHome: string; dataDir: string; evalsDir: string },
): Promise<Manifest> {
	const out = snapshotDir(o.dataDir, def.name);
	if (existsSync(out)) {
		if (!existsSync(join(out, "manifest.json"))) {
			throw new Error(
				`${out} 已存在但里面没有 manifest.json，不是 eval build 建的快照，不会删除它`,
			);
		}
		rmSync(out, { recursive: true, force: true });
	}
	const manifest = await exportSnapshot(
		scenarioPath(def.mock),
		o.sourceHome,
		def.as_of,
		out,
		{ news: def.fixtures.news },
	);
	const rows = new Map(
		(manifest.content?.series ?? []).map((s) => [s.id, s.rows]),
	);
	const missing = def.require_series.filter((id) => !(rows.get(id) ?? 0));
	if (missing.length > 0) {
		rmSync(out, { recursive: true, force: true });
		throw new Error(
			`场景 ${def.name} 缺少序列（截至 ${def.as_of} 没有数据）：${missing.join(", ")}；先运行 houseview eval fetch`,
		);
	}
	const file = committedManifest(o.evalsDir, def.name);
	mkdirSync(join(o.evalsDir, "scenarios", def.name), { recursive: true });
	writeFileSync(file, `${JSON.stringify(manifest, null, "\t")}\n`);
	return manifest;
}

function listFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const e of readdirSync(dir, { withFileTypes: true })) {
			const p = join(dir, e.name);
			if (e.isDirectory()) walk(p);
			else out.push(relative(root, p).split(sep).join("/"));
		}
	};
	walk(root);
	return out.sort();
}

function readManifest(file: string): Manifest | null {
	try {
		return zManifest.parse(JSON.parse(readFileSync(file, "utf8")));
	} catch {
		return null;
	}
}

/**
 * Re-hashes every file of the built snapshot against its own manifest.json.
 * Throws SnapshotError (naming the build command) when the snapshot is
 * missing, a file is missing, changed or unexpected.
 */
export function verifySnapshot(
	name: string,
	o: { dataDir: string; evalsDir: string },
): {
	home: string;
	manifest: Manifest;
	snapshotId: string;
	matchesCommitted: boolean;
} {
	const dir = snapshotDir(o.dataDir, name);
	const fix = `先运行 houseview eval build --scenarios ${name}`;
	const manifestFile = join(dir, "manifest.json");
	if (!existsSync(manifestFile)) {
		throw new SnapshotError(`场景 ${name} 的快照不存在（${dir}）；${fix}`);
	}
	const manifest = readManifest(manifestFile);
	if (!manifest) {
		throw new SnapshotError(
			`场景 ${name} 的快照清单无法解析（${manifestFile}）；${fix}`,
		);
	}
	const problems: string[] = [];
	for (const [rel, want] of Object.entries(manifest.files)) {
		const p = join(dir, rel);
		if (!existsSync(p)) problems.push(`缺少 ${rel}`);
		else if (sha256(readFileSync(p)) !== want) problems.push(`${rel} 已改变`);
	}
	for (const rel of listFiles(dir)) {
		if (rel !== "manifest.json" && !Object.hasOwn(manifest.files, rel)) {
			problems.push(`多出 ${rel}`);
		}
	}
	if (problems.length > 0) {
		const shown = problems.slice(0, 5).join("，");
		const more = problems.length > 5 ? ` 等 ${problems.length} 处` : "";
		throw new SnapshotError(
			`场景 ${name} 的快照和清单对不上：${shown}${more}；${fix}`,
		);
	}
	const id = snapshotId(manifest);
	const committed = readManifest(committedManifest(o.evalsDir, name));
	return {
		home: join(dir, "home"),
		manifest,
		snapshotId: id,
		matchesCommitted: committed !== null && snapshotId(committed) === id,
	};
}
