import type { IsoDate } from "@houseview/protocol";

/** Every method returns SnapTrade's JSON exactly as received. */
export interface SnapTradeClient {
	listAuthorizations(): Promise<unknown[]>;
	listAccounts(): Promise<unknown[]>;
	/** `AllAccountPositionsResponse` */
	getPositions(accountId: string): Promise<unknown>;
	getBalances(accountId: string): Promise<unknown[]>;
	/** `AccountTransactionsResponse`; `limit` defaults to 1000. */
	getTransactions(
		accountId: string,
		q?: {
			startDate?: IsoDate;
			endDate?: IsoDate;
			offset?: number;
			limit?: number;
		},
	): Promise<unknown>;
}
