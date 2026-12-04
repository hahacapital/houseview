import {
	createHash,
	randomBytes,
	randomUUID,
	timingSafeEqual,
} from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Scope, UtcString } from "@houseview/protocol";
import {
	isMainOnlyScope,
	isSubset,
	TOKEN_TTL_MAX_SEC,
	TOKEN_TTL_MIN_SEC,
} from "@houseview/protocol";
import Database from "better-sqlite3";
import type { DateTime } from "luxon";
import { type Clock, isoUtc } from "../time.js";
import { migrate } from "./migrate.js";
import type { InboxRow, OutboxRow } from "./queues.js";
import * as q from "./queues.js";

export class ScopeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScopeError";
	}
}

/** The parent token is invalid, expired, revoked or its attempt has ended. */
export class InvalidParentToken extends ScopeError {
	constructor() {
		super("parent token is invalid");
		this.name = "InvalidParentToken";
	}
}

export class JobStateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JobStateError";
	}
}

export type JobStatus =
	| "queued"
	| "running"
	| "succeeded"
	| "failed"
	| "cancelled";
export type { InboxRow, OutboxRow };
export type AttemptStatus = "running" | "succeeded" | "failed" | "stale";

export interface Job {
	id: string;
	kind: string;
	key: string;
	payload: unknown;
	status: JobStatus;
	maxAttempts: number;
	createdAt: string;
	updatedAt: string;
	/** The job that enqueued this one (a chain step), if any. */
	parentId: string | null;
}
export interface Attempt {
	id: string;
	jobId: string;
	n: number;
	status: AttemptStatus;
	pid: number | null;
	tokenId: string | null;
	sessionId: string | null;
	startedAt: string;
	endedAt: string | null;
	costUsd: string | null;
	error: string | null;
	/** Unattended runs (plan 6 F2): the process start time recorded with pid. */
	pidStarted: string | null;
	harness: string | null;
	model: string | null;
	tokensIn: number | null;
	tokensOut: number | null;
	/** cost_usd is an estimate (always, for harness runs). */
	costEstimated: boolean | null;
}

/** What a finished harness run adds to its attempt row (plan 6 F2). */
export interface AttemptRun {
	harness?: string;
	model?: string | null;
	tokensIn?: number;
	tokensOut?: number;
	costEstimated?: boolean;
}
export interface TokenInfo {
	id: string;
	scopes: Scope[];
	depth: number;
	attemptId: string | null;
	expiresAt: string;
}

export type ProposalStatus =
	| "open"
	| "awaiting_confirmation"
	| "applied"
	| "cancelled"
	| "expired";

/** A config_propose result waiting for config_apply (plan 6 part B). */
export interface Proposal {
	id: string;
	change: unknown;
	preview: unknown;
	/** {resource: sha256} when the proposal was made; apply refuses if any changed. */
	baseHashes: Record<string, string>;
	status: ProposalStatus;
	client: string | null;
	createdAt: string;
	expiresAt: string;
	decidedAt: string | null;
}

function toProposal(r: Row): Proposal {
	return {
		id: r.id as string,
		change: JSON.parse(r.change as string),
		preview: JSON.parse(r.preview as string),
		baseHashes: JSON.parse(r.base_hashes as string),
		status: r.status as ProposalStatus,
		client: (r.client as string | null) ?? null,
		createdAt: r.created_at as string,
		expiresAt: r.expires_at as string,
		decidedAt: (r.decided_at as string | null) ?? null,
	};
}

const MAX_DEPTH = 2;
const TOKEN_RE = /^hvt_([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

type Row = Record<string, unknown>;

function toJob(r: Row): Job {
	return {
		id: r.id as string,
		kind: r.kind as string,
		key: r.key as string,
		payload: JSON.parse(r.payload as string),
		status: r.status as JobStatus,
		maxAttempts: r.max_attempts as number,
		createdAt: r.created_at as string,
		updatedAt: r.updated_at as string,
		parentId: (r.parent_id as string | null) ?? null,
	};
}
function toAttempt(r: Row): Attempt {
	return {
		id: r.id as string,
		jobId: r.job_id as string,
		n: r.n as number,
		status: r.status as AttemptStatus,
		pid: (r.pid as number | null) ?? null,
		tokenId: (r.token_id as string | null) ?? null,
		sessionId: (r.session_id as string | null) ?? null,
		startedAt: r.started_at as string,
		endedAt: (r.ended_at as string | null) ?? null,
		costUsd: (r.cost_usd as string | null) ?? null,
		error: (r.error as string | null) ?? null,
		pidStarted: (r.pid_started as string | null) ?? null,
		harness: (r.harness as string | null) ?? null,
		model: (r.model as string | null) ?? null,
		tokensIn: (r.tokens_in as number | null) ?? null,
		tokensOut: (r.tokens_out as number | null) ?? null,
		costEstimated:
			r.cost_estimated === null || r.cost_estimated === undefined
				? null
				: r.cost_estimated === 1,
	};
}
function toTokenInfo(r: Row): TokenInfo {
	return {
		id: r.id as string,
		scopes: JSON.parse(r.scopes as string) as Scope[],
		depth: r.depth as number,
		attemptId: (r.attempt_id as string | null) ?? null,
		expiresAt: r.expires_at as string,
	};
}
const sha = (s: string) => createHash("sha256").update(s).digest();

export class StateStore {
	protected readonly db: Database.Database;
	protected readonly clock: Clock;

	constructor(path: string, clock: Clock) {
		mkdirSync(dirname(path), { recursive: true });
		this.clock = clock;
		this.db = new Database(path);
		try {
			// Version check first, so a too-new database is not touched at all.
			migrate(this.db, path);
			this.db.pragma("journal_mode = WAL");
			this.db.pragma("foreign_keys = ON");
		} catch (e) {
			this.db.close();
			throw e;
		}
	}

	close(): void {
		this.db.close();
	}

	protected now(): string {
		return isoUtc(this.clock());
	}

	/** Insert an outbox row; reusable inside a transaction. Idempotent on idemKey. */
	protected insertOutbox(o: {
		kind: string;
		idemKey: string;
		payload: unknown;
		jobId?: string | null;
		attemptId?: string | null;
	}): boolean {
		return q.outboxPut(this.db, this.now(), o.kind, o.idemKey, o.payload, {
			jobId: o.jobId ?? undefined,
			attemptId: o.attemptId ?? undefined,
		});
	}

	/** Current time from the injected clock. */
	clockNow(): DateTime {
		return this.clock();
	}

	transaction<T>(fn: () => T): T {
		return this.db.transaction(fn)();
	}

	/** Open or awaiting proposals at or past expires_at become expired; returns how many. */
	expireProposals(): number {
		const now = this.now();
		return this.db
			.prepare(
				`UPDATE proposals SET status = 'expired', decided_at = ?
				 WHERE status IN ('open', 'awaiting_confirmation') AND expires_at <= ?`,
			)
			.run(now, now).changes;
	}

	/** Delete applied, cancelled and expired proposals decided before `before`. */
	deleteProposalsDecidedBefore(before: UtcString): number {
		return this.db
			.prepare(
				`DELETE FROM proposals
				 WHERE status IN ('applied', 'cancelled', 'expired') AND decided_at < ?`,
			)
			.run(before).changes;
	}

	inboxPut(source: string, eventKey: string, payload: unknown): boolean {
		return q.inboxPut(this.db, this.now(), source, eventKey, payload);
	}
	inboxClaim(limit: number, sources?: string[]): InboxRow[] {
		return q.inboxClaim(this.db, limit, sources);
	}
	inboxDone(id: number, error?: string): void {
		q.inboxDone(this.db, this.now(), id, error);
	}
	outboxPut(
		kind: string,
		idemKey: string,
		payload: unknown,
		link?: { jobId?: string; attemptId?: string; nextAt?: UtcString },
	): boolean {
		return q.outboxPut(this.db, this.now(), kind, idemKey, payload, link);
	}
	outboxClaim(limit: number, kinds?: string[]): OutboxRow[] {
		return q.outboxClaim(this.db, this.now(), limit, kinds);
	}
	outboxDone(id: number): void {
		q.outboxDone(this.db, this.now(), id);
	}
	outboxFail(id: number, error: string, retryAt: UtcString | null): void {
		q.outboxFail(this.db, id, error, retryAt);
	}
	getInbox(id: number): InboxRow | null {
		return q.getInbox(this.db, id);
	}
	getOutbox(id: number): OutboxRow | null {
		return q.getOutbox(this.db, id);
	}
	outboxResetSending(uncertainKinds?: string[]): number {
		return q.outboxResetSending(this.db, uncertainKinds);
	}

	// ---- outbox and kv additions (plan 6 D2) ----

	outboxRelease(id: number, error: string, nextAt: UtcString): void {
		q.outboxRelease(this.db, id, error, nextAt);
	}
	outboxMarkUncertain(id: number): void {
		q.outboxMarkUncertain(this.db, id);
	}
	/** Replace a row's payload (e.g. record the remote message id after sending). */
	outboxAnnotate(id: number, payload: unknown): void {
		q.outboxSetPayload(this.db, id, payload);
	}
	outboxByIdem(idemKey: string): OutboxRow | null {
		return q.outboxByIdem(this.db, idemKey);
	}
	outboxList(kind?: string): OutboxRow[] {
		return q.outboxList(this.db, kind);
	}
	kvGet(key: string): string | null {
		return q.kvGet(this.db, key);
	}
	kvSet(key: string, value: string): void {
		q.kvSet(this.db, this.now(), key, value);
	}
	kvDelete(key: string): void {
		q.kvDelete(this.db, key);
	}
	/** Every key starting with `prefix`, with its value, in key order. */
	kvList(prefix: string): { key: string; value: string }[] {
		return q.kvList(this.db, prefix);
	}
	/** Adds `by` to an integer value (missing = 0) and returns the new value. */
	kvIncr(key: string, by = 1): number {
		return this.transaction(() => {
			const n = Number(q.kvGet(this.db, key) ?? "0") + by;
			q.kvSet(this.db, this.now(), key, String(n));
			return n;
		});
	}
	inboxResetProcessing(): number {
		return q.inboxResetProcessing(this.db);
	}

	listRunningAttempts(): Attempt[] {
		return (
			this.db
				.prepare("SELECT * FROM attempts WHERE status='running' ORDER BY rowid")
				.all() as Row[]
		).map(toAttempt);
	}

	enqueueJob(j: {
		kind: string;
		key: string;
		payload: unknown;
		maxAttempts?: number;
		parentId?: string;
	}): Job {
		return this.db.transaction(() => {
			const existing = this.db
				.prepare("SELECT * FROM jobs WHERE key=?")
				.get(j.key) as Row | undefined;
			if (existing) return toJob(existing);
			const now = this.now();
			const id = randomUUID();
			this.db
				.prepare(
					"INSERT INTO jobs(id,kind,key,payload,status,max_attempts,created_at,updated_at,parent_id) VALUES (?,?,?,?,'queued',?,?,?,?)",
				)
				.run(
					id,
					j.kind,
					j.key,
					JSON.stringify(j.payload),
					j.maxAttempts ?? 3,
					now,
					now,
					j.parentId ?? null,
				);
			return this.getJob(id) as Job;
		})();
	}

	getJob(id: string): Job | null {
		const r = this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) as
			| Row
			| undefined;
		return r ? toJob(r) : null;
	}

	listJobs(status?: JobStatus): Job[] {
		const rows = status
			? this.db
					.prepare(
						"SELECT * FROM jobs WHERE status=? ORDER BY created_at, rowid",
					)
					.all(status)
			: this.db.prepare("SELECT * FROM jobs ORDER BY created_at, rowid").all();
		return (rows as Row[]).map(toJob);
	}

	getAttempt(id: string): Attempt | null {
		const r = this.db.prepare("SELECT * FROM attempts WHERE id=?").get(id) as
			| Row
			| undefined;
		return r ? toAttempt(r) : null;
	}

	startAttempt(
		jobId: string,
		o: {
			scopes: Scope[];
			ttlSec: number;
			parentToken?: string;
			spawn?: unknown;
		},
	): { attempt: Attempt; token: string } {
		return this.db.transaction(() => {
			const j = this.getJob(jobId);
			if (j && j.status !== "queued")
				throw new JobStateError(`job ${jobId} is ${j.status}, not queued`);
			const now = this.now();
			const attemptId = randomUUID();
			const n =
				((
					this.db
						.prepare("SELECT MAX(n) m FROM attempts WHERE job_id=?")
						.get(jobId) as { m: number | null }
				).m ?? 0) + 1;
			// FK on job_id makes a missing job throw here, rolling everything back.
			this.db
				.prepare(
					"INSERT INTO attempts(id,job_id,n,status,started_at) VALUES (?,?,?,'running',?)",
				)
				.run(attemptId, jobId, n, now);
			const { id: tokenId, token } = this.issueTokenRow({
				scopes: o.scopes,
				ttlSec: o.ttlSec,
				parentToken: o.parentToken,
				attemptId,
			});
			this.db
				.prepare("UPDATE attempts SET token_id=? WHERE id=?")
				.run(tokenId, attemptId);
			this.db
				.prepare("UPDATE jobs SET status='running', updated_at=? WHERE id=?")
				.run(now, jobId);
			if (o.spawn !== undefined)
				this.insertOutbox({
					kind: "spawn",
					idemKey: `spawn:${attemptId}`,
					payload: o.spawn,
					jobId,
					attemptId,
				});
			return { attempt: this.getAttempt(attemptId) as Attempt, token };
		})();
	}

	/**
	 * `pidStarted` is the process start time (orphans.ts): with the pid it
	 * tells the same process from a later one that reused the pid.
	 */
	setAttemptPid(id: string, pid: number, pidStarted?: string | null): void {
		this.db
			.prepare("UPDATE attempts SET pid=?, pid_started=? WHERE id=?")
			.run(pid, pidStarted ?? null, id);
	}

	setAttemptSession(id: string, sessionId: string): void {
		this.db
			.prepare("UPDATE attempts SET session_id=? WHERE id=?")
			.run(sessionId, id);
	}

	finishAttempt(
		id: string,
		r: {
			status: "succeeded" | "failed";
			costUsd?: string;
			error?: string;
		} & AttemptRun,
	): boolean {
		return this.db.transaction(() => {
			if (this.getAttempt(id)?.status !== "running") return false;
			this.settleAttempt(id, r.status, r);
			return true;
		})();
	}

	/**
	 * Settles a running attempt and opens the job's next attempt in one
	 * transaction, so the job stays `running` throughout (plan 6 H2: the
	 * provenance rewrite on the same session is a new attempt that
	 * maxAttempts does not limit, 〔我定〕23). `settled` is false, and nothing
	 * changed, when the attempt was no longer running; `next` is null when the
	 * job was cancelled meanwhile.
	 */
	followUpAttempt(
		id: string,
		r: {
			status: "succeeded" | "failed";
			costUsd?: string;
			error?: string;
		} & AttemptRun,
		next: { scopes: Scope[]; ttlSec: number; spawn?: unknown },
	): {
		settled: boolean;
		next: { attempt: Attempt; token: string } | null;
	} {
		return this.db.transaction(() => {
			const a = this.getAttempt(id);
			if (a?.status !== "running") return { settled: false, next: null };
			if (this.settleAttempt(id, r.status, r) === "cancelled")
				return { settled: true, next: null };
			this.db
				.prepare("UPDATE jobs SET status='queued', updated_at=? WHERE id=?")
				.run(this.now(), a.jobId);
			return { settled: true, next: this.startAttempt(a.jobId, next) };
		})();
	}

	/**
	 * Close a running attempt: revoke its tokens and move the job on
	 * (queued while attempts remain, else failed; cancelled jobs stay cancelled).
	 * "stale" is treated like "failed" for the job transition.
	 * Returns the job's resulting status. Caller must hold a transaction.
	 */
	settleAttempt(
		id: string,
		status: "succeeded" | "failed" | "stale",
		r: { costUsd?: string; error?: string } & AttemptRun = {},
	): JobStatus {
		const a = this.getAttempt(id) as Attempt;
		const now = this.now();
		this.db
			.prepare(
				"UPDATE attempts SET status=?, ended_at=?, cost_usd=?, error=?, harness=COALESCE(?,harness), model=COALESCE(?,model), tokens_in=COALESCE(?,tokens_in), tokens_out=COALESCE(?,tokens_out), cost_estimated=COALESCE(?,cost_estimated) WHERE id=?",
			)
			.run(
				status,
				now,
				r.costUsd ?? null,
				r.error ?? null,
				r.harness ?? null,
				r.model ?? null,
				r.tokensIn ?? null,
				r.tokensOut ?? null,
				r.costEstimated === undefined ? null : r.costEstimated ? 1 : 0,
				id,
			);
		this.db
			.prepare(
				"UPDATE tokens SET revoked_at=? WHERE attempt_id=? AND revoked_at IS NULL",
			)
			.run(now, id);
		const job = this.getJob(a.jobId) as Job;
		if (job.status === "cancelled") return "cancelled";
		const next: JobStatus =
			status === "succeeded"
				? "succeeded"
				: a.n < job.maxAttempts
					? "queued"
					: "failed";
		this.db
			.prepare("UPDATE jobs SET status=?, updated_at=? WHERE id=?")
			.run(next, now, a.jobId);
		return next;
	}

	issueToken(o: {
		scopes: Scope[];
		ttlSec: number;
		parentToken?: string;
		attemptId?: string;
	}): string {
		return this.issueTokenRow(o).token;
	}

	private issueTokenRow(o: {
		scopes: Scope[];
		ttlSec: number;
		parentToken?: string;
		attemptId?: string;
	}): { id: string; token: string } {
		if (
			!Number.isInteger(o.ttlSec) ||
			o.ttlSec < TOKEN_TTL_MIN_SEC ||
			o.ttlSec > TOKEN_TTL_MAX_SEC
		)
			throw new RangeError(
				`ttlSec must be an integer from ${TOKEN_TTL_MIN_SEC} to ${TOKEN_TTL_MAX_SEC}`,
			);
		const mainOnly = o.scopes.find(isMainOnlyScope);
		if (mainOnly !== undefined)
			throw new ScopeError(`${mainOnly} 只给主 agent`);
		let depth = 1;
		let parentId: string | null = null;
		let parentExpires: string | null = null;
		let attemptId = o.attemptId ?? null;
		if (o.parentToken !== undefined) {
			const p = this.verifyToken(o.parentToken);
			if (!p) throw new InvalidParentToken();
			if (!isSubset(o.scopes, p.scopes))
				throw new ScopeError("scopes exceed parent token");
			depth = p.depth + 1;
			parentId = p.id;
			parentExpires = p.expiresAt;
			// A child dies with its parent's attempt (also enforced via the chain).
			attemptId ??= p.attemptId;
			if (depth > MAX_DEPTH) throw new ScopeError("token depth exceeded");
		}
		const id = randomUUID();
		const secret = randomBytes(32).toString("base64url");
		const now = this.clock();
		const exp = now.plus({ seconds: o.ttlSec });
		if (!exp.isValid) throw new RangeError("token expiry is not a valid time");
		let expires = isoUtc(exp);
		if (parentExpires !== null && parentExpires < expires)
			expires = parentExpires;
		this.db
			.prepare(
				"INSERT INTO tokens(id,secret_hash,scopes,depth,parent_id,attempt_id,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?)",
			)
			.run(
				id,
				sha(secret).toString("hex"),
				JSON.stringify(o.scopes),
				depth,
				parentId,
				attemptId,
				expires,
				isoUtc(now),
			);
		return { id, token: `hvt_${id}.${secret}` };
	}

	verifyToken(token: string): TokenInfo | null {
		const m = TOKEN_RE.exec(token);
		if (!m) return null;
		const [, id, secret] = m as unknown as [string, string, string];
		const r = this.db.prepare("SELECT * FROM tokens WHERE id=?").get(id) as
			| Row
			| undefined;
		if (!r) return null;
		const want = Buffer.from(r.secret_hash as string, "hex");
		const got = sha(secret);
		if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
		return this.tokenChainLive(r) ? toTokenInfo(r) : null;
	}

	/**
	 * The token row and every ancestor are live: not revoked, not expired, and
	 * any bound attempt still running. Fails closed on a broken chain.
	 */
	private tokenChainLive(r: Row): boolean {
		const now = this.now();
		let cur: Row | undefined = r;
		for (let hop = 0; ; hop++) {
			if (!this.tokenRowLive(cur, now)) return false;
			const parent = (cur.parent_id as string | null) ?? null;
			if (parent === null) return true;
			if (hop >= MAX_DEPTH) return false;
			cur = this.db.prepare("SELECT * FROM tokens WHERE id=?").get(parent) as
				| Row
				| undefined;
			if (!cur) return false;
		}
	}

	/**
	 * Runs `write` only while the already-verified token `tokenId` is still
	 * live, checking again inside one IMMEDIATE transaction: the write lock is
	 * held from the check until `write` returns, so the attempt cannot be ended
	 * (here or by another process) between the decision and the write. `write`
	 * must be synchronous; it gets the token's attempt (null when the token is
	 * not bound to one). Returns `{live: false}` without calling `write` when
	 * the token or its attempt has ended since it was verified.
	 */
	whileTokenLive<T>(
		tokenId: string,
		write: (attempt: Attempt | null) => T,
	): { live: true; value: T } | { live: false } {
		return this.db
			.transaction(() => {
				const r = this.db
					.prepare("SELECT * FROM tokens WHERE id=?")
					.get(tokenId) as Row | undefined;
				if (r === undefined || !this.tokenChainLive(r))
					return { live: false as const };
				const attemptId = (r.attempt_id as string | null) ?? null;
				const attempt = attemptId === null ? null : this.getAttempt(attemptId);
				return { live: true as const, value: write(attempt) };
			})
			.immediate();
	}

	private tokenRowLive(r: Row, now: string): boolean {
		if (r.revoked_at) return false;
		if ((r.expires_at as string) <= now) return false;
		const attemptId = (r.attempt_id as string | null) ?? null;
		if (attemptId && this.getAttempt(attemptId)?.status !== "running")
			return false;
		return true;
	}

	revokeToken(id: string): void {
		this.db
			.prepare(
				"UPDATE tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL",
			)
			.run(this.now(), id);
	}

	// ---- config proposals (plan 6 part B) ----

	proposalPut(p: {
		id: string;
		change: unknown;
		preview: unknown;
		baseHashes: Record<string, string>;
		client: string | null;
		expiresAt: string;
	}): void {
		this.db
			.prepare(
				"INSERT INTO proposals(id,change,preview,base_hashes,status,client,created_at,expires_at) VALUES (?,?,?,?,'open',?,?,?)",
			)
			.run(
				p.id,
				JSON.stringify(p.change),
				JSON.stringify(p.preview),
				JSON.stringify(p.baseHashes),
				p.client,
				this.now(),
				p.expiresAt,
			);
	}

	getProposal(id: string): Proposal | null {
		const r = this.db.prepare("SELECT * FROM proposals WHERE id=?").get(id) as
			| Row
			| undefined;
		return r ? toProposal(r) : null;
	}

	/** Newest first. */
	listProposals(statuses: ProposalStatus[]): Proposal[] {
		if (statuses.length === 0) return [];
		return (
			this.db
				.prepare(
					`SELECT * FROM proposals WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at DESC, rowid DESC`,
				)
				.all(...statuses) as Row[]
		).map(toProposal);
	}

	/** Move a proposal from one of `from` to `to`; false when it was not in `from`. */
	proposalTransition(
		id: string,
		from: ProposalStatus[],
		to: ProposalStatus,
	): boolean {
		const decided =
			to === "open" || to === "awaiting_confirmation" ? null : this.now();
		return (
			this.db
				.prepare(
					`UPDATE proposals SET status=?, decided_at=? WHERE id=? AND status IN (${from.map(() => "?").join(",")})`,
				)
				.run(to, decided, id, ...from).changes === 1
		);
	}

	/** cost_usd of the latest `n` finished attempts of jobs of `kind`, newest first. */
	recentAttemptCosts(kind: string, n: number): string[] {
		return (
			this.db
				.prepare(
					"SELECT a.cost_usd c FROM attempts a JOIN jobs j ON a.job_id=j.id WHERE j.kind=? AND a.cost_usd IS NOT NULL AND a.status<>'running' ORDER BY a.ended_at DESC, a.rowid DESC LIMIT ?",
				)
				.all(kind, n) as { c: string }[]
		).map((r) => r.c);
	}

	// ---- scheduler and in-process jobs (plan 6 part E) ----
	// kvGet/kvSet/kvDelete/kvIncr are defined with the outbox helpers above.

	/**
	 * queued → running with an attempt that has no token and no process: the
	 * daemon runs the job itself (sync, rules, ...). recover() settles such an
	 * attempt as stale after a crash, so the job is retried.
	 */
	beginJobRun(jobId: string): Attempt {
		return this.db.transaction(() => {
			const j = this.getJob(jobId);
			if (j?.status !== "queued")
				throw new JobStateError(
					`job ${jobId} is ${j?.status ?? "missing"}, not queued`,
				);
			const id = randomUUID();
			const n =
				((
					this.db
						.prepare("SELECT MAX(n) m FROM attempts WHERE job_id=?")
						.get(jobId) as { m: number | null }
				).m ?? 0) + 1;
			const now = this.now();
			this.db
				.prepare(
					"INSERT INTO attempts(id,job_id,n,status,started_at) VALUES (?,?,?,'running',?)",
				)
				.run(id, jobId, n, now);
			this.db
				.prepare("UPDATE jobs SET status='running', updated_at=? WHERE id=?")
				.run(now, jobId);
			return this.getAttempt(id) as Attempt;
		})();
	}

	/**
	 * End an attempt begun with beginJobRun. "retry" fails the attempt and
	 * queues the job again while attempts remain; "failed" fails the job now.
	 * Returns the job's resulting status.
	 */
	endJobRun(
		attemptId: string,
		r: { outcome: "succeeded" | "failed" | "retry"; error?: string },
	): JobStatus {
		return this.db.transaction(() => {
			const a = this.getAttempt(attemptId);
			if (a === null) throw new JobStateError(`no attempt ${attemptId}`);
			if (a.status !== "running") return (this.getJob(a.jobId) as Job).status;
			const next = this.settleAttempt(
				attemptId,
				r.outcome === "succeeded" ? "succeeded" : "failed",
				r.error === undefined ? {} : { error: r.error },
			);
			if (r.outcome !== "failed" || next !== "queued") return next;
			this.db
				.prepare("UPDATE jobs SET status='failed', updated_at=? WHERE id=?")
				.run(this.now(), a.jobId);
			return "failed";
		})();
	}

	/**
	 * Record why an ended attempt ended when it has no error yet (a
	 * workflow a restart ended after its wait for an answer ran out); false
	 * when the attempt is running, missing, or already has an error.
	 */
	noteAttemptError(id: string, error: string): boolean {
		return (
			this.db
				.prepare(
					"UPDATE attempts SET error=? WHERE id=? AND status<>'running' AND error IS NULL",
				)
				.run(error, id).changes === 1
		);
	}

	/** Attempts of a job, oldest first. */
	listAttempts(jobId: string): Attempt[] {
		return (
			this.db
				.prepare("SELECT * FROM attempts WHERE job_id=? ORDER BY n")
				.all(jobId) as Row[]
		).map(toAttempt);
	}

	// ---- spend (plan 6 F3) ----

	/**
	 * Every attempt with a cost that ended in [from, to), and not after
	 * `asOf` when given: its job's kind, its harness and cost_usd. Failed and
	 * timed-out attempts count too. A workflow step's attempt counts under its
	 * workflow's kind (the workflow job itself never records a cost).
	 */
	attemptCostsEnded(
		from: UtcString,
		to: UtcString,
		asOf?: UtcString,
	): { kind: string; harness: string | null; costUsd: string }[] {
		return (
			this.db
				.prepare(
					"SELECT COALESCE(p.kind, j.kind) kind, a.harness harness, a.cost_usd c FROM attempts a JOIN jobs j ON a.job_id=j.id LEFT JOIN jobs p ON p.id=j.parent_id WHERE a.cost_usd IS NOT NULL AND a.ended_at IS NOT NULL AND a.ended_at>=? AND a.ended_at<? AND (? IS NULL OR a.ended_at<=?) ORDER BY a.ended_at, a.rowid",
				)
				.all(from, to, asOf ?? null, asOf ?? null) as {
				kind: string;
				harness: string | null;
				c: string;
			}[]
		).map((r) => ({ kind: r.kind, harness: r.harness, costUsd: r.c }));
	}

	/**
	 * Unattended runs, newest first: jobs of `kinds`, or with an attempt that
	 * ran a harness; `kind` narrows to one job kind. A workflow's steps (jobs
	 * with a parent) are part of their workflow's run, not runs of their own.
	 */
	recentRuns(o: {
		kinds: readonly string[];
		kind?: string;
		limit: number;
	}): Job[] {
		const inKinds = o.kinds.map(() => "?").join(",") || "NULL";
		return (
			this.db
				.prepare(
					`SELECT * FROM jobs j WHERE j.parent_id IS NULL AND (j.kind IN (${inKinds}) OR EXISTS (SELECT 1 FROM attempts a WHERE a.job_id=j.id AND a.harness IS NOT NULL)) AND (? IS NULL OR j.kind=?) ORDER BY j.created_at DESC, j.rowid DESC LIMIT ?`,
				)
				.all(...o.kinds, o.kind ?? null, o.kind ?? null, o.limit) as Row[]
		).map(toJob);
	}
	// ---- workflows (plan 6 part G) ----

	/** Jobs whose parent_id is `parentId`, oldest first. */
	listChildJobs(parentId: string): Job[] {
		return (
			this.db
				.prepare(
					"SELECT * FROM jobs WHERE parent_id=? ORDER BY created_at, rowid",
				)
				.all(parentId) as Row[]
		).map(toJob);
	}

	/**
	 * For the latest `n` finished jobs of `parentKind` (newest first), the
	 * costs of their children's attempts; a workflow's cost is its steps'.
	 * Parents whose steps recorded no cost are left out.
	 */
	recentChildCosts(parentKind: string, n: number): string[][] {
		const parents = this.db
			.prepare(
				"SELECT id FROM jobs WHERE kind=? AND status IN ('succeeded','failed') ORDER BY updated_at DESC, rowid DESC LIMIT ?",
			)
			.all(parentKind, n) as { id: string }[];
		const q = this.db.prepare(
			"SELECT a.cost_usd c FROM jobs c JOIN attempts a ON a.job_id=c.id WHERE c.parent_id=? AND a.cost_usd IS NOT NULL",
		);
		return parents
			.map((p) => (q.all(p.id) as { c: string }[]).map((r) => r.c))
			.filter((cs) => cs.length > 0);
	}

	/**
	 * Move a job from one of `from` to `to` without touching its attempts;
	 * false when it was not in `from`. The workflow coordinator uses it where
	 * a run that ended well still decides the step: a step that answered
	 * "failed" or asked a question (needs_input) the user must answer first.
	 */
	jobTransition(id: string, from: JobStatus[], to: JobStatus): boolean {
		if (from.length === 0) return false;
		return (
			this.db
				.prepare(
					`UPDATE jobs SET status=?, updated_at=? WHERE id=? AND status IN (${from.map(() => "?").join(",")})`,
				)
				.run(to, this.now(), id, ...from).changes === 1
		);
	}
}
