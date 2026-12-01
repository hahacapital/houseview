import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Manifest } from "@houseview/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildScenario,
	loadScenarios,
	type ScenarioDef,
	SnapshotError,
	snapshotId,
	verifySnapshot,
} from "../src/index.js";
import { sourceHome, writeScenario } from "./support/eval-env.js";

let src: string;
let evalsDir: string;
let dataDir: string;
let def: ScenarioDef;
let manifest: Manifest;
const opts = () => ({ sourceHome: src, dataDir, evalsDir });

beforeAll(async () => {
	src = sourceHome();
	evalsDir = mkdtempSync(join(tmpdir(), "hv-evt-evals-"));
	dataDir = mkdtempSync(join(tmpdir(), "hv-evt-data-"));
	writeScenario(evalsDir, "t-baseline");
	writeScenario(evalsDir, "t-missing", [
		"yahoo:VTI:close_raw",
		"fred:NOPE",
		"yahoo:ZZZ:close_raw",
	]);
	writeScenario(evalsDir, "t-other");
	const defs = loadScenarios(evalsDir);
	def = defs.get("t-baseline") as ScenarioDef;
	manifest = await buildScenario(def, opts());
}, 120_000);

afterAll(() => {
	for (const d of [src, evalsDir, dataDir])
		rmSync(d, { recursive: true, force: true });
});

const snapDir = (name: string) => join(dataDir, "snapshots", name);
const committed = (name: string) =>
	join(evalsDir, "scenarios", name, "manifest.json");

describe("snapshotId", () => {
	it("is 16 hex chars of the sorted file map and ignores key order", () => {
		const id = snapshotId(manifest);
		expect(id).toMatch(/^[0-9a-f]{16}$/);
		const reversed = Object.fromEntries(
			Object.entries(manifest.files).reverse(),
		);
		expect(snapshotId({ ...manifest, files: reversed })).toBe(id);
		expect(snapshotId({ ...manifest, createdAt: "2020-01-01T00:00:00Z" })).toBe(
			id,
		);
		const [k] = Object.keys(manifest.files);
		expect(
			snapshotId({
				...manifest,
				files: { ...manifest.files, [k as string]: "0".repeat(64) },
			}),
		).not.toBe(id);
	});
});

describe("buildScenario / verifySnapshot", () => {
	it("build writes manifest to the repo dir", () => {
		expect(readFileSync(committed("t-baseline"), "utf8")).toBe(
			`${JSON.stringify(manifest, null, "\t")}\n`,
		);
		expect(existsSync(join(snapDir("t-baseline"), "manifest.json"))).toBe(true);
		const v = verifySnapshot("t-baseline", { dataDir, evalsDir });
		expect(v.home).toBe(join(snapDir("t-baseline"), "home"));
		expect(v.manifest).toEqual(manifest);
		expect(v.snapshotId).toBe(snapshotId(manifest));
		expect(v.matchesCommitted).toBe(true);
	});

	it("matchesCommitted is false when the committed manifest differs or is absent", () => {
		const file = committed("t-baseline");
		const orig = readFileSync(file, "utf8");
		try {
			const m = JSON.parse(orig) as Manifest;
			const [k] = Object.keys(m.files);
			m.files[k as string] = "0".repeat(64);
			writeFileSync(file, JSON.stringify(m));
			expect(
				verifySnapshot("t-baseline", { dataDir, evalsDir }).matchesCommitted,
			).toBe(false);
			rmSync(file);
			expect(
				verifySnapshot("t-baseline", { dataDir, evalsDir }).matchesCommitted,
			).toBe(false);
		} finally {
			writeFileSync(file, orig);
		}
	});

	it("rebuild replaces only a directory that holds a manifest", async () => {
		const other = snapDir("t-other");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "keep.txt"), "mine");
		const defs = loadScenarios(evalsDir);
		await expect(
			buildScenario(defs.get("t-other") as ScenarioDef, opts()),
		).rejects.toThrow(/manifest\.json/);
		expect(readFileSync(join(other, "keep.txt"), "utf8")).toBe("mine");
		expect(existsSync(committed("t-other"))).toBe(false);

		writeFileSync(join(snapDir("t-baseline"), "stale.txt"), "old");
		const m = await buildScenario(def, opts());
		expect(existsSync(join(snapDir("t-baseline"), "stale.txt"))).toBe(false);
		expect(
			JSON.parse(readFileSync(committed("t-baseline"), "utf8")) as Manifest,
		).toEqual(m);
		expect(verifySnapshot("t-baseline", { dataDir, evalsDir }).snapshotId).toBe(
			snapshotId(m),
		);
	}, 120_000);

	it("missing require_series fails and removes out", async () => {
		const defs = loadScenarios(evalsDir);
		const err = await buildScenario(
			defs.get("t-missing") as ScenarioDef,
			opts(),
		).catch((e: Error) => e);
		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toContain("fred:NOPE");
		expect((err as Error).message).toContain("yahoo:ZZZ:close_raw");
		expect((err as Error).message).not.toContain("yahoo:VTI:close_raw");
		expect(existsSync(snapDir("t-missing"))).toBe(false);
		expect(existsSync(committed("t-missing"))).toBe(false);
	}, 120_000);

	it("verify detects a changed file", () => {
		const f = join(
			snapDir("t-baseline"),
			"home",
			"ledger",
			"transactions.jsonl",
		);
		const orig = readFileSync(f);
		try {
			const bad = Buffer.from(orig);
			bad[0] = (bad[0] as number) ^ 1;
			writeFileSync(f, bad);
			expect(() => verifySnapshot("t-baseline", { dataDir, evalsDir })).toThrow(
				SnapshotError,
			);
			expect(() => verifySnapshot("t-baseline", { dataDir, evalsDir })).toThrow(
				/eval build --scenarios t-baseline/,
			);
			rmSync(f);
			expect(() => verifySnapshot("t-baseline", { dataDir, evalsDir })).toThrow(
				/eval build --scenarios t-baseline/,
			);
		} finally {
			writeFileSync(f, orig);
		}
		expect(() =>
			verifySnapshot("t-baseline", { dataDir, evalsDir }),
		).not.toThrow();
	});

	it("verify rejects an extra file and a snapshot that was never built", () => {
		const extra = join(snapDir("t-baseline"), "home", "stray.txt");
		writeFileSync(extra, "x");
		try {
			expect(() => verifySnapshot("t-baseline", { dataDir, evalsDir })).toThrow(
				/stray\.txt/,
			);
		} finally {
			rmSync(extra);
		}
		expect(() => verifySnapshot("t-nothing", { dataDir, evalsDir })).toThrow(
			SnapshotError,
		);
		expect(() => verifySnapshot("t-nothing", { dataDir, evalsDir })).toThrow(
			/eval build --scenarios t-nothing/,
		);
	});
});
