import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	CONFIG_FILE_NAMES,
	CONFIG_FILE_SCHEMAS,
	type ConfigFileName,
	type ConfigSnapshot,
} from "@houseview/protocol";
import { Document, parse as parseYaml } from "yaml";
import type { ZodError } from "zod";
import { atomicWriteText } from "../store/files.js";
import { type Clock, isoUtc } from "../time.js";
import {
	appendChange,
	type ChangeRecord,
	type ChangeSource,
	readChanges,
} from "./changes.js";
import { checkCron } from "./schedule.js";

/** The hash of a file that does not exist. */
export const ABSENT = "absent";

/** Applied to before/after before they reach changes.jsonl (C3 sets the real one). */
export type Redact = (v: unknown) => unknown;

export interface ConfigError {
	file: ConfigFileName;
	message: string;
}

export type ReloadListener = (
	config: ConfigSnapshot,
	file: ConfigFileName,
) => void;

export interface ChangeMeta {
	source: ChangeSource;
	proposal_id?: string;
	undo_of?: string;
	note?: string;
}

export function sha256(text: string | Buffer): string {
	return createHash("sha256").update(text).digest("hex");
}

export function isConfigFile(f: string): f is ConfigFileName {
	return (CONFIG_FILE_NAMES as string[]).includes(f);
}

export function defaultsFor<F extends ConfigFileName>(f: F): ConfigSnapshot[F] {
	return CONFIG_FILE_SCHEMAS[f].parse({}) as ConfigSnapshot[F];
}

function allDefaults(): ConfigSnapshot {
	return Object.fromEntries(
		CONFIG_FILE_NAMES.map((f) => [f, defaultsFor(f)]),
	) as unknown as ConfigSnapshot;
}

function zodMessage(e: ZodError): string {
	return e.issues
		.slice(0, 5)
		.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
		.join("; ");
}

/** The first cron croner rejects (zod only checks there are 5 fields). */
function badCron(v: unknown): string | undefined {
	const o = v as {
		items?: { id: string; cron?: string }[];
		agent_connectors?: { id: string; schedule_cron: string }[];
	};
	const crons = [
		...(o.items ?? []).flatMap((i) =>
			i.cron === undefined ? [] : [[i.id, i.cron] as const],
		),
		...(o.agent_connectors ?? []).map((c) => [c.id, c.schedule_cron] as const),
	];
	for (const [id, cron] of crons) {
		try {
			checkCron(cron);
		} catch (e) {
			return `${id}: ${e instanceof Error ? e.message : "cron 无效"}`;
		}
	}
	return undefined;
}

const HEADER =
	" Houseview 配置。通过对话修改（config_propose → config_apply）；直接手改也会被记录进 changes.jsonl。";

/**
 * The YAML files under <home>/config. Holds the last valid value of each in
 * memory; a hand edit that fails validation is recorded but never replaces it.
 * The daemon is the only writer (plan 6 Global Constraints).
 */
export class ConfigStore {
	private cfg: ConfigSnapshot = allDefaults();
	/** after_sha256 of each file's last change record (ABSENT when none). */
	private readonly recorded = new Map<string, string>();
	private readonly errs = new Map<ConfigFileName, string>();
	private readonly listeners = new Set<ReloadListener>();
	private redact: Redact = (v) => v;

	constructor(
		readonly home: string,
		private readonly clock: Clock,
		private readonly hooks: {
			/** Test seam: runs after a file is written, before its change is recorded. */
			afterFileWrite?: (file: ConfigFileName) => void;
		} = {},
	) {
		// Start from each file's last good recorded value, so an invalid file
		// left by an earlier run still leaves the right value in memory.
		const lastGood = new Map<string, ChangeRecord>();
		for (const r of readChanges(home)) {
			this.recorded.set(r.file, r.after_sha256);
			if (r.source !== "invalid_manual_edit") lastGood.set(r.file, r);
		}
		for (const f of CONFIG_FILE_NAMES) {
			const r = lastGood.get(f);
			if (r === undefined || r.after_sha256 === ABSENT) continue;
			const p = CONFIG_FILE_SCHEMAS[f].safeParse(r.after);
			if (p.success) this.set(f, p.data);
		}
	}

	path(file: ConfigFileName): string {
		return join(this.home, "config", `${file}.yaml`);
	}

	/** sha256 of the file's bytes, or ABSENT. */
	hash(file: ConfigFileName): string {
		const p = this.path(file);
		return existsSync(p) ? sha256(readFileSync(p)) : ABSENT;
	}

	/** The last valid value of every file. */
	current(): ConfigSnapshot {
		return structuredClone(this.cfg);
	}

	/** Files whose current contents fail validation (hand edits). */
	errors(): ConfigError[] {
		return CONFIG_FILE_NAMES.filter((f) => this.errs.has(f)).map((f) => ({
			file: f,
			message: this.errs.get(f) as string,
		}));
	}

	/** Install the redactor for changes.jsonl (plan 6 C3). */
	setRedactor(fn: Redact): void {
		this.redact = fn;
	}

	/** Called after every write or recorded hand edit; returns an unsubscribe. */
	onReload(fn: ReloadListener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/**
	 * Read every file. A file whose hash differs from its last change record is
	 * a hand edit: recorded as manual_edit (valid) or invalid_manual_edit (the
	 * old value stays in memory). `noteFor` lets the caller attach a note and
	 * proposal id (an apply interrupted between writing and recording).
	 */
	load(
		noteFor?: (
			file: ConfigFileName,
			hash: string,
		) => { note: string; proposal_id: string } | undefined,
	): { config: ConfigSnapshot; errors: ConfigError[] } {
		for (const f of CONFIG_FILE_NAMES) {
			const h = this.hash(f);
			const parsed = this.parseFile(f);
			const edited = h !== (this.recorded.get(f) ?? ABSENT);
			if (edited) {
				const extra = noteFor?.(f, h);
				this.record({
					file: f,
					meta: {
						source: parsed.ok ? "manual_edit" : "invalid_manual_edit",
						...extra,
					},
					before: this.cfg[f],
					after: parsed.ok ? parsed.value : parsed.raw,
					beforeHash: this.recorded.get(f) ?? ABSENT,
					afterHash: h,
				});
			}
			if (parsed.ok) {
				this.errs.delete(f);
				this.set(f, parsed.value);
				if (edited) this.notify(f);
			} else this.errs.set(f, parsed.message);
		}
		return { config: this.current(), errors: this.errors() };
	}

	/** The YAML text `write` would produce; throws ZodError when invalid. */
	render(file: ConfigFileName, value: unknown): string {
		const v = CONFIG_FILE_SCHEMAS[file].parse(value);
		const doc = new Document(v);
		doc.commentBefore = HEADER;
		return doc.toString({ lineWidth: 0 });
	}

	/** Validate, write atomically, record the change, update memory and notify. */
	write(file: ConfigFileName, value: unknown, meta: ChangeMeta): ChangeRecord {
		const text = this.render(file, value);
		const beforeHash = this.hash(file);
		atomicWriteText(this.path(file), text);
		this.hooks.afterFileWrite?.(file);
		const after = CONFIG_FILE_SCHEMAS[file].parse(parseYaml(text));
		return this.commit(file, meta, after, beforeHash, sha256(text));
	}

	/** Delete the file (back to defaults), record and notify: undo of a first write. */
	remove(file: ConfigFileName, meta: ChangeMeta): ChangeRecord {
		const beforeHash = this.hash(file);
		rmSync(this.path(file), { force: true });
		this.hooks.afterFileWrite?.(file);
		return this.commit(file, meta, defaultsFor(file), beforeHash, ABSENT);
	}

	/**
	 * Record a change to something that is not a config file (vault grants,
	 * installed connector code); the target's own code did the change.
	 */
	recordExternal(
		file: string,
		meta: ChangeMeta,
		before: unknown,
		after: unknown,
		beforeHash: string,
		afterHash: string,
	): ChangeRecord {
		return this.record({ file, meta, before, after, beforeHash, afterHash });
	}

	private commit(
		file: ConfigFileName,
		meta: ChangeMeta,
		after: unknown,
		beforeHash: string,
		afterHash: string,
	): ChangeRecord {
		const r = this.record({
			file,
			meta,
			before: this.cfg[file],
			after,
			beforeHash,
			afterHash,
		});
		this.errs.delete(file);
		this.set(file, after);
		this.notify(file);
		return r;
	}

	private record(o: {
		file: string;
		meta: ChangeMeta;
		before: unknown;
		after: unknown;
		beforeHash: string;
		afterHash: string;
	}): ChangeRecord {
		const r: ChangeRecord = {
			id: `change_${randomBytes(6).toString("hex")}`,
			at: isoUtc(this.clock()),
			file: o.file,
			source: o.meta.source,
			...(o.meta.proposal_id !== undefined && {
				proposal_id: o.meta.proposal_id,
			}),
			...(o.meta.undo_of !== undefined && { undo_of: o.meta.undo_of }),
			...(o.meta.note !== undefined && { note: o.meta.note }),
			before: this.redact(o.before),
			after: this.redact(o.after),
			before_sha256: o.beforeHash,
			after_sha256: o.afterHash,
		};
		appendChange(this.home, r);
		this.recorded.set(o.file, o.afterHash);
		return r;
	}

	private set(file: ConfigFileName, value: unknown): void {
		(this.cfg as unknown as Record<string, unknown>)[file] =
			structuredClone(value);
	}

	private notify(file: ConfigFileName): void {
		const snap = this.current();
		for (const fn of this.listeners) {
			try {
				fn(snap, file);
			} catch {
				/* a listener's failure must not undo a recorded change */
			}
		}
	}

	/** The file as it is on disk now, validated (defaults when absent). */
	readFile(
		f: ConfigFileName,
	): { ok: true; value: unknown } | { ok: false; message: string } {
		const r = this.parseFile(f);
		return r.ok ? r : { ok: false, message: r.message };
	}

	private parseFile(
		f: ConfigFileName,
	):
		| { ok: true; value: unknown }
		| { ok: false; message: string; raw: unknown } {
		const p = this.path(f);
		if (!existsSync(p)) return { ok: true, value: defaultsFor(f) };
		const text = readFileSync(p, "utf8");
		let doc: unknown;
		try {
			doc = parseYaml(text) ?? {};
		} catch (e) {
			const why = e instanceof Error ? e.message.split("\n")[0] : "";
			return {
				ok: false,
				message: `${f}.yaml 不是合法的 YAML：${why}`,
				raw: { unparsed: text.slice(0, 4000) },
			};
		}
		const r = CONFIG_FILE_SCHEMAS[f].safeParse(doc);
		if (r.success) {
			const bad = badCron(r.data);
			if (bad === undefined) return { ok: true, value: r.data };
			return { ok: false, message: `${f}.yaml 校验不过：${bad}`, raw: doc };
		}
		return {
			ok: false,
			message: `${f}.yaml 校验不过：${zodMessage(r.error)}`,
			raw: doc,
		};
	}
}
