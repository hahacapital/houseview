import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type Account,
	type Authorization,
	type IsoDate,
	type PositionSnapshot,
	type ReconcileResult,
	type Transaction,
	zAccount,
	zAuthorization,
	zPositionSnapshot,
	zReconcileResult,
	zTransaction,
} from "@houseview/protocol";
import { z } from "zod";
import { appendJsonl, atomicWriteText, readJsonl, stringify } from "./files.js";

const zAccountsFile = z.object({
	accounts: z.array(zAccount),
	authorizations: z.array(zAuthorization),
});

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

	writeSnapshot(stateDate: IsoDate, snaps: PositionSnapshot[]): void {
		atomicWriteText(
			this.path("positions", `${stateDate}.json`),
			stringify(snaps),
		);
	}

	readSnapshot(stateDate: IsoDate): PositionSnapshot[] | null {
		const p = this.path("positions", `${stateDate}.json`);
		if (!existsSync(p)) return null;
		return z
			.array(zPositionSnapshot)
			.parse(JSON.parse(readFileSync(p, "utf8")));
	}

	snapshotDates(): IsoDate[] {
		const dir = this.path("positions");
		if (!existsSync(dir)) return [];
		return readdirSync(dir)
			.filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
			.map((f) => f.slice(0, -".json".length))
			.sort();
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
