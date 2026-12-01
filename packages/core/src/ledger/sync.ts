import type {
	IsoDate,
	PositionSnapshot,
	Transaction,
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
import { addDays, stateDate } from "../time.js";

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

export async function syncBrokerage(
	client: SnapTradeClient,
	ledger: Ledger,
	now: DateTime,
): Promise<SyncReport> {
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
				}),
			);
			const txns: Transaction[] = page.data.map((r) =>
				toTransaction(acct.id, r),
			);
			newTransactions += ledger.appendTransactions(txns);
			offset += page.data.length;
			if (page.data.length === 0 || offset >= (page.pagination?.total ?? 0)) {
				break;
			}
		}
		if (disabled.has(acct.authorizationId)) staleAccounts.push(acct.id);
	}
	ledger.writeSnapshot(sd, snaps);
	return {
		stateDate: sd,
		accounts: accounts.length,
		newTransactions,
		staleAccounts,
	};
}
