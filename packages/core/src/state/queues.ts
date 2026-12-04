import type { UtcString } from "@houseview/protocol";
import type Database from "better-sqlite3";

export type InboxStatus = "pending" | "processing" | "done" | "failed";
export type OutboxStatus = "pending" | "sending" | "done" | "failed";

export interface InboxRow {
	id: number;
	source: string;
	eventKey: string;
	payload: unknown;
	status: InboxStatus;
	receivedAt: string;
	processedAt: string | null;
	error: string | null;
}
export interface OutboxRow {
	id: number;
	kind: string;
	idemKey: string;
	payload: unknown;
	jobId: string | null;
	attemptId: string | null;
	status: OutboxStatus;
	tries: number;
	nextAt: string | null;
	lastError: string | null;
	createdAt: string;
	doneAt: string | null;
	/** A crash or timeout cut a send short: it may have gone out (plan 6 〔我定〕7). */
	uncertain: boolean;
}

type Row = Record<string, unknown>;

function toInbox(r: Row): InboxRow {
	return {
		id: r.id as number,
		source: r.source as string,
		eventKey: r.event_key as string,
		payload: JSON.parse(r.payload as string),
		status: r.status as InboxStatus,
		receivedAt: r.received_at as string,
		processedAt: (r.processed_at as string | null) ?? null,
		error: (r.error as string | null) ?? null,
	};
}
function toOutbox(r: Row): OutboxRow {
	return {
		id: r.id as number,
		kind: r.kind as string,
		idemKey: r.idem_key as string,
		payload: JSON.parse(r.payload as string),
		jobId: (r.job_id as string | null) ?? null,
		attemptId: (r.attempt_id as string | null) ?? null,
		status: r.status as OutboxStatus,
		tries: r.tries as number,
		nextAt: (r.next_at as string | null) ?? null,
		lastError: (r.last_error as string | null) ?? null,
		createdAt: r.created_at as string,
		doneAt: (r.done_at as string | null) ?? null,
		uncertain: Boolean(r.uncertain),
	};
}

export function inboxPut(
	db: Database.Database,
	now: string,
	source: string,
	eventKey: string,
	payload: unknown,
): boolean {
	return (
		db
			.prepare(
				"INSERT OR IGNORE INTO inbox(source,event_key,payload,status,received_at) VALUES (?,?,?,'pending',?)",
			)
			.run(source, eventKey, JSON.stringify(payload), now).changes > 0
	);
}

/** Claim pending rows (optionally only from the given sources), marking them processing. */
export function inboxClaim(
	db: Database.Database,
	limit: number,
	sources?: string[],
): InboxRow[] {
	if (sources && sources.length === 0) return [];
	return db.transaction(() => {
		const filter = sources
			? `AND source IN (${sources.map(() => "?").join(",")})`
			: "";
		const rows = db
			.prepare(
				`SELECT * FROM inbox WHERE status='pending' ${filter} ORDER BY id LIMIT ?`,
			)
			.all(...(sources ?? []), limit) as Row[];
		const upd = db.prepare("UPDATE inbox SET status='processing' WHERE id=?");
		for (const r of rows) {
			upd.run(r.id);
			r.status = "processing";
		}
		return rows.map(toInbox);
	})();
}

export function inboxDone(
	db: Database.Database,
	now: string,
	id: number,
	error?: string,
): void {
	db.prepare(
		"UPDATE inbox SET status=?, processed_at=?, error=? WHERE id=?",
	).run(error === undefined ? "done" : "failed", now, error ?? null, id);
}

export function outboxPut(
	db: Database.Database,
	now: string,
	kind: string,
	idemKey: string,
	payload: unknown,
	link?: { jobId?: string; attemptId?: string; nextAt?: UtcString },
): boolean {
	return (
		db
			.prepare(
				`INSERT OR IGNORE INTO outbox(kind,idem_key,payload,job_id,attempt_id,status,tries,next_at,created_at)
				 VALUES (?,?,?,?,?,'pending',0,?,?)`,
			)
			.run(
				kind,
				idemKey,
				JSON.stringify(payload),
				link?.jobId ?? null,
				link?.attemptId ?? null,
				link?.nextAt ?? now,
				now,
			).changes > 0
	);
}

/** Claim due pending rows (optionally only the given kinds), marking them sending. */
export function outboxClaim(
	db: Database.Database,
	now: string,
	limit: number,
	kinds?: string[],
): OutboxRow[] {
	if (kinds && kinds.length === 0) return [];
	return db.transaction(() => {
		const filter = kinds
			? `AND kind IN (${kinds.map(() => "?").join(",")})`
			: "";
		const rows = db
			.prepare(
				`SELECT * FROM outbox WHERE status='pending' AND next_at <= ? ${filter} ORDER BY id LIMIT ?`,
			)
			.all(now, ...(kinds ?? []), limit) as Row[];
		const upd = db.prepare(
			"UPDATE outbox SET status='sending', tries=tries+1 WHERE id=?",
		);
		for (const r of rows) {
			upd.run(r.id);
			r.status = "sending";
			r.tries = (r.tries as number) + 1;
		}
		return rows.map(toOutbox);
	})();
}

export function outboxDone(
	db: Database.Database,
	now: string,
	id: number,
): void {
	db.prepare("UPDATE outbox SET status='done', done_at=? WHERE id=?").run(
		now,
		id,
	);
}

export function outboxFail(
	db: Database.Database,
	id: number,
	error: string,
	retryAt: UtcString | null,
): void {
	if (retryAt === null)
		db.prepare(
			"UPDATE outbox SET status='failed', last_error=? WHERE id=?",
		).run(error, id);
	else
		db.prepare(
			"UPDATE outbox SET status='pending', last_error=?, next_at=? WHERE id=?",
		).run(error, retryAt, id);
}

/**
 * Rows a crash left 'sending' go back to pending. Rows of `uncertainKinds`
 * are flagged: whether they went out is unknown (push, plan 6 〔我定〕7).
 */
export function outboxResetSending(
	db: Database.Database,
	uncertainKinds: string[] = [],
): number {
	const flag =
		uncertainKinds.length === 0
			? ""
			: `, uncertain = CASE WHEN kind IN (${uncertainKinds.map(() => "?").join(",")}) THEN 1 ELSE uncertain END`;
	return db
		.prepare(`UPDATE outbox SET status='pending'${flag} WHERE status='sending'`)
		.run(...uncertainKinds).changes;
}

/** Back to pending at `nextAt` and the claim's try returned (the row was never really tried). */
export function outboxRelease(
	db: Database.Database,
	id: number,
	error: string,
	nextAt: UtcString,
): void {
	db.prepare(
		"UPDATE outbox SET status='pending', tries=MAX(tries-1,0), last_error=?, next_at=? WHERE id=?",
	).run(error, nextAt, id);
}

export function outboxMarkUncertain(db: Database.Database, id: number): void {
	db.prepare("UPDATE outbox SET uncertain=1 WHERE id=?").run(id);
}

export function outboxSetPayload(
	db: Database.Database,
	id: number,
	payload: unknown,
): void {
	db.prepare("UPDATE outbox SET payload=? WHERE id=?").run(
		JSON.stringify(payload),
		id,
	);
}

export function outboxByIdem(
	db: Database.Database,
	idemKey: string,
): OutboxRow | null {
	const r = db.prepare("SELECT * FROM outbox WHERE idem_key=?").get(idemKey) as
		| Row
		| undefined;
	return r ? toOutbox(r) : null;
}

export function outboxList(db: Database.Database, kind?: string): OutboxRow[] {
	const rows = kind
		? db.prepare("SELECT * FROM outbox WHERE kind=? ORDER BY id").all(kind)
		: db.prepare("SELECT * FROM outbox ORDER BY id").all();
	return (rows as Row[]).map(toOutbox);
}

// ---- kv ----

export function kvGet(db: Database.Database, key: string): string | null {
	const r = db.prepare("SELECT value FROM kv WHERE key=?").get(key) as
		| { value: string }
		| undefined;
	return r?.value ?? null;
}

export function kvSet(
	db: Database.Database,
	now: string,
	key: string,
	value: string,
): void {
	db.prepare(
		"INSERT INTO kv(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
	).run(key, value, now);
}

export function kvDelete(db: Database.Database, key: string): void {
	db.prepare("DELETE FROM kv WHERE key=?").run(key);
}

/** Every key starting with `prefix`, with its value, in key order. */
export function kvList(
	db: Database.Database,
	prefix: string,
): { key: string; value: string }[] {
	return db
		.prepare(
			"SELECT key, value FROM kv WHERE substr(key, 1, length(?)) = ? ORDER BY key",
		)
		.all(prefix, prefix) as { key: string; value: string }[];
}
export function inboxResetProcessing(db: Database.Database): number {
	return db
		.prepare("UPDATE inbox SET status='pending' WHERE status='processing'")
		.run().changes;
}

export function getInbox(db: Database.Database, id: number): InboxRow | null {
	const r = db.prepare("SELECT * FROM inbox WHERE id=?").get(id) as
		| Row
		| undefined;
	return r ? toInbox(r) : null;
}
export function getOutbox(db: Database.Database, id: number): OutboxRow | null {
	const r = db.prepare("SELECT * FROM outbox WHERE id=?").get(id) as
		| Row
		| undefined;
	return r ? toOutbox(r) : null;
}
