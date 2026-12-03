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
	link?: { jobId?: string; attemptId?: string },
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
				now,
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

export function outboxResetSending(db: Database.Database): number {
	return db
		.prepare("UPDATE outbox SET status='pending' WHERE status='sending'")
		.run().changes;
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
