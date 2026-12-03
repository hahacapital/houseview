import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
	type Account,
	type Authorization,
	type IsoDate,
	type PositionSnapshot,
	type ReconcileResult,
	type Transaction,
	type UtcString,
	zAccount,
	zAuthorization,
	zPositionSnapshot,
	zReconcileResult,
	zTransaction,
	zUtc,
} from "@houseview/protocol";
import { z } from "zod";
import { appendJsonl, atomicWriteText, readJsonl, stringify } from "./files.js";

const zAccountsFile = z.object({
	accounts: z.array(zAccount),
	authorizations: z.array(zAuthorization),
});

/** One line of positions/<date>.jsonl: every account's snapshot from one sync. */
const zSnapshotVersion = z.object({
	syncedAt: zUtc,
	snapshots: z.array(zPositionSnapshot),
});
type SnapshotVersion = z.infer<typeof zSnapshotVersion>;

const key = (t: { accountId: string; transactionId: string }) =>
	`${t.accountId}\u0000${t.transactionId}`;

/**
 * Append-only ledger under `<home>/ledger`.
 *
 * Assumes a single writer per home (houseviewd is the only writer): the
 * known-id set is cached per instance and never re-read from disk.
 */
export class Ledger {
	private knownIds: Set<string> | null = null;

	constructor(private readonly home: string) {}

	private path(...p: string[]): string {
		return join(this.home, "ledger", ...p);
	}

	writeAccounts(accounts: Account[], auths: Authorization[]): void {
		atomicWriteText(
			this.path("accounts.json"),
			stringify({ accounts, authorizations: auths }),
		);
	}

	readAccounts(): { accounts: Account[]; authorizations: Authorization[] } {
		const p = this.path("accounts.json");
		if (!existsSync(p)) return { accounts: [], authorizations: [] };
		return zAccountsFile.parse(JSON.parse(readFileSync(p, "utf8")));
	}

	appendTransactions(txns: Transaction[]): number {
		const known = this.ids();
		const seen = new Set<string>();
		const fresh: Transaction[] = [];
		for (const t of txns) {
			const k = key(t);
			if (known.has(k) || seen.has(k)) continue;
			seen.add(k);
			fresh.push(t);
		}
		// Cache only after the write succeeded, so a failed append can be retried.
		const n = appendJsonl(this.path("transactions.jsonl"), fresh);
		for (const k of seen) known.add(k);
		return n;
	}

	transactions(f?: {
		accountId?: string;
		start?: IsoDate;
		end?: IsoDate;
	}): Transaction[] {
		return this.allTransactions().filter(
			(t) =>
				(f?.accountId === undefined || t.accountId === f.accountId) &&
				(f?.start === undefined || t.tradeDate >= f.start) &&
				(f?.end === undefined || t.tradeDate <= f.end),
		);
	}

	/**
	 * Appends one version `{syncedAt, snapshots}` to positions/<date>.jsonl.
	 * A version already present is not written again (a replayed sync), and a
	 * version older than the newest one is refused, so versions only grow and
	 * a ref naming one (or an instant) always resolves to the same rows. A
	 * legacy positions/<date>.json is first turned into the file's first line.
	 */
	writeSnapshot(
		stateDate: IsoDate,
		snaps: PositionSnapshot[],
		syncedAt: UtcString,
	): void {
		const jsonl = this.path("positions", `${stateDate}.jsonl`);
		const legacy = this.path("positions", `${stateDate}.json`);
		if (!existsSync(jsonl) && existsSync(legacy)) {
			// The rename-into-place is atomic; a crash before the unlink leaves
			// both files and the .jsonl wins on read.
			const first = this.legacyVersion(stateDate);
			atomicWriteText(jsonl, `${stringify(first)}\n`);
		}
		if (existsSync(legacy)) unlinkSync(legacy);
		const versions = this.versions(stateDate);
		if (versions.some((v) => v.syncedAt === syncedAt)) return;
		const newest = versions.at(-1)?.syncedAt;
		if (newest !== undefined && syncedAt < newest)
			throw new Error(
				`positions/${stateDate}: version ${syncedAt} is out of order (newest is ${newest})`,
			);
		appendJsonl(jsonl, [{ syncedAt, snapshots: snaps }]);
	}

	/**
	 * One version of the day's snapshots: `version` picks the one synced at
	 * exactly that instant, `visibleAt` the newest synced at or before it, and
	 * neither the newest. null when there is no such version.
	 */
	readSnapshot(
		stateDate: IsoDate,
		o: { version?: UtcString; visibleAt?: UtcString } = {},
	): PositionSnapshot[] | null {
		const vs = this.versions(stateDate);
		const pick =
			o.version !== undefined
				? vs.find((v) => v.syncedAt === o.version)
				: o.visibleAt !== undefined
					? vs.filter((v) => v.syncedAt <= (o.visibleAt as string)).at(-1)
					: vs.at(-1);
		return pick?.snapshots ?? null;
	}

	/** The day's versions (syncedAt instants), oldest first. */
	snapshotVersions(stateDate: IsoDate): UtcString[] {
		return this.versions(stateDate).map((v) => v.syncedAt);
	}

	snapshotDates(): IsoDate[] {
		const dir = this.path("positions");
		if (!existsSync(dir)) return [];
		const dates = new Set<IsoDate>();
		for (const f of readdirSync(dir)) {
			const m = /^(\d{4}-\d{2}-\d{2})\.jsonl?$/.exec(f);
			if (m !== null) dates.add(m[1] as IsoDate);
		}
		return [...dates].sort();
	}

	private versions(stateDate: IsoDate): SnapshotVersion[] {
		const jsonl = this.path("positions", `${stateDate}.jsonl`);
		if (existsSync(jsonl))
			return readJsonl(jsonl).map((r) => zSnapshotVersion.parse(r));
		const legacy = this.legacyVersion(stateDate);
		return legacy === null ? [] : [legacy];
	}

	/**
	 * A pre-versioning positions/<date>.json as a single version. It has no
	 * sync time, so it takes the latest account asOf in it (the sync ran no
	 * earlier than that), or the start of the day when it is empty.
	 */
	private legacyVersion(stateDate: IsoDate): SnapshotVersion | null {
		const p = this.path("positions", `${stateDate}.json`);
		if (!existsSync(p)) return null;
		const snapshots = z
			.array(zPositionSnapshot)
			.parse(JSON.parse(readFileSync(p, "utf8")));
		const syncedAt = snapshots.reduce<UtcString | null>(
			(m, s) => (m === null || s.asOf > m ? s.asOf : m),
			null,
		);
		return { syncedAt: syncedAt ?? `${stateDate}T00:00:00Z`, snapshots };
	}

	appendReconcile(r: ReconcileResult): void {
		appendJsonl(this.path("reconcile.jsonl"), [r]);
	}

	readReconcile(): ReconcileResult[] {
		return readJsonl(this.path("reconcile.jsonl")).map((r) =>
			zReconcileResult.parse(r),
		);
	}

	private allTransactions(): Transaction[] {
		return readJsonl(this.path("transactions.jsonl")).map((r) =>
			zTransaction.parse(r),
		);
	}

	private ids(): Set<string> {
		this.knownIds ??= new Set(this.allTransactions().map(key));
		return this.knownIds;
	}
}
