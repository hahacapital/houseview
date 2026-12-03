import type {
	IsoDate,
	PositionSnapshot,
	Transaction,
	UtcString,
} from "@houseview/protocol";
import { Decimal } from "decimal.js";
import type { DateTime } from "luxon";
import { z } from "zod";
import type { SnapTradeClient } from "../connectors/brokerage/client.js";
import {
	toAccount,
	toAuthorization,
	toPositions,
	toTransaction,
} from "../connectors/brokerage/normalize.js";
import type { Ledger } from "../store/ledger.js";
import { addDays, isoUtc, stateDate } from "../time.js";

export interface SyncReport {
	stateDate: IsoDate;
	accounts: number;
	newTransactions: number;
	staleAccounts: string[];
}

const zBalances = z.array(
	z
		.object({
			currency: z.object({ code: z.string() }).nullable().optional(),
			cash: z.number().nullable().optional(),
		})
		.loose(),
);

const zTxPage = z.object({
	data: z.array(z.unknown()),
	pagination: z.object({ total: z.number() }).partial().optional(),
});

function usdCash(raw: unknown): Decimal | null {
	const usd = zBalances.parse(raw).find((b) => b.currency?.code === "USD");
	return usd?.cash == null ? null : new Decimal(String(usd.cash));
}

const PAGE_SIZE = 1000;

/**
 * Pulls authorizations, accounts, positions and transactions into the ledger.
 * Transaction pages are followed until `pagination.total` is reached or, when
 * the response has no total, until a page is empty or shorter than requested.
 * Nothing depends on the order the transactions arrive in.
 */
export async function syncBrokerage(
	client: SnapTradeClient,
	ledger: Ledger,
	now: DateTime,
	opts: {
		pageSize?: number;
		/**
		 * The snapshot version's syncedAt, asked for right before it is written
		 * (default: `now`). The daemon stamps the write instant so a read made
		 * while the sync ran never sees the version appear in its past.
		 */
		stamp?: (stateDate: IsoDate) => UtcString;
	} = {},
): Promise<SyncReport> {
	const limit = opts.pageSize ?? PAGE_SIZE;
	const sd = stateDate(now);
	const authorizations = (await client.listAuthorizations()).map(
		toAuthorization,
	);
	const accounts = (await client.listAccounts()).map(toAccount);
	ledger.writeAccounts(accounts, authorizations);

	const disabled = new Set(
		authorizations.filter((a) => a.disabled).map((a) => a.id),
	);
	const snaps: PositionSnapshot[] = [];
	let newTransactions = 0;
	const staleAccounts: string[] = [];

	for (const acct of accounts) {
		const snap = toPositions(acct.id, await client.getPositions(acct.id), sd);
		snaps.push({ ...snap, cash: usdCash(await client.getBalances(acct.id)) });

		const latest = ledger
			.transactions({ accountId: acct.id })
			.reduce<IsoDate | null>(
				(m, t) => (m === null || t.tradeDate > m ? t.tradeDate : m),
				null,
			);
		const startDate = latest === null ? undefined : addDays(latest, -7);
		let offset = 0;
		for (;;) {
			const page = zTxPage.parse(
				await client.getTransactions(acct.id, {
					...(startDate === undefined ? {} : { startDate }),
					offset,
					limit,
				}),
			);
			const txns: Transaction[] = page.data.map((r) =>
				toTransaction(acct.id, r),
			);
			newTransactions += ledger.appendTransactions(txns);
			offset += page.data.length;
			const total = page.pagination?.total;
			const done =
				page.data.length === 0 ||
				(total === undefined ? page.data.length < limit : offset >= total);
			if (done) break;
		}
		if (disabled.has(acct.authorizationId)) staleAccounts.push(acct.id);
	}
	ledger.writeSnapshot(sd, snaps, opts.stamp?.(sd) ?? isoUtc(now));
	return {
		stateDate: sd,
		accounts: accounts.length,
		newTransactions,
		staleAccounts,
	};
}
