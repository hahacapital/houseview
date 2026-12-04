import type { HandlerTable } from "./context.js";
import { calendarQuery, newsQuery, seriesQuery, seriesSearch } from "./data.js";
import {
	portfolioChanges,
	portfolioGet,
	reconcileStatus,
	transactionsQuery,
} from "./portfolio.js";

/** Handlers for protocol/src/tools/read.ts. */
export const READ_HANDLERS: HandlerTable = {
	portfolio_get: portfolioGet,
	portfolio_changes: portfolioChanges,
	transactions_query: transactionsQuery,
	reconcile_status: reconcileStatus,
	series_search: seriesSearch,
	series_query: seriesQuery,
	news_query: newsQuery,
	calendar_query: calendarQuery,
};
