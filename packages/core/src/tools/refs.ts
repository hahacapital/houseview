import { decimalString, parseRef } from "@houseview/protocol";
import type { Decimal } from "decimal.js";
import { readRunValue } from "./backtest.js";
import type { ToolContext } from "./context.js";
import { clean, MAX_TITLE } from "./data.js";
import { portfolioChanges, portfolioGet } from "./portfolio.js";

export class RefNotFound extends Error {
	constructor(ref: string) {
		super(`ref not found: ${ref}`);
		this.name = "RefNotFound";
	}
}

const str = (d: Decimal | null): string | null =>
	d === null ? null : decimalString(d);

/** Recomputes the value a ref points at, from the ledger, stores or run records. */
export function resolveRef(
	ctx: ToolContext,
	ref: string,
): string | number | null {
	const p = parseRef(ref);
	const miss = () => new RefNotFound(ref);
	switch (p.kind) {
		case "pos": {
			const snap = ctx.ledger
				.readSnapshot(p.stateDate)
				?.find((s) => s.accountId === p.accountId);
			const pos = snap?.positions.find((x) => x.symbol === p.symbol);
			if (pos === undefined) throw miss();
			return str(pos[p.field]);
		}
		case "cash": {
			const snap = ctx.ledger
				.readSnapshot(p.stateDate)
				?.find((s) => s.accountId === p.accountId);
			if (snap === undefined) throw miss();
			return str(snap.cash);
		}
		case "txn": {
			const t = ctx.ledger
				.transactions({ accountId: p.accountId })
				.find((x) => x.transactionId === p.transactionId);
			if (t === undefined) throw miss();
			return str(t[p.field]);
		}
		case "rec": {
			const r = ctx.ledger.readReconcile()[p.index];
			const issue = r?.issues[p.issue];
			if (r === undefined || r.checkedAt !== p.checkedAt || issue === undefined)
				throw miss();
			return str(issue[p.field]);
		}
		case "pf": {
			const v = portfolioGet(ctx, { as_of: p.asOf });
			if (p.symbol === null) {
				if (p.field === "totalValue") return v.totalValue.value;
				if (p.field === "cash") return v.cash.value;
				throw miss();
			}
			const h = v.holdings.find((x) => x.symbol === p.symbol);
			if (h === undefined) throw miss();
			if (p.field === "totalValue" || p.field === "cash") throw miss();
			return h[p.field].value;
		}
		case "chg": {
			const c = portfolioChanges(ctx, { from: p.from, to: p.to }).changes.find(
				(x) => x.symbol === p.symbol,
			);
			if (c === undefined) throw miss();
			return c[p.field].value;
		}
		case "series": {
			const pt = ctx.series
				.query([p.seriesId], p.asOf, p.obsDate, p.obsDate)
				[p.seriesId]?.find(
					(x) => x.obsDate === p.obsDate && x.vintage === p.vintage,
				);
			if (pt === undefined) throw miss();
			return pt.value;
		}
		case "cal": {
			const e = ctx.events.getCalendar(p.eventId);
			// visible only if the event was already known at asOf
			if (e === null || e.availableAt > p.asOf) throw miss();
			return e.epsForecast;
		}
		case "news": {
			const n = ctx.events.getNews(p.newsId);
			if (n === null) throw miss();
			return clean(n.title, MAX_TITLE);
		}
		case "bt": {
			// parseRef has checked the run id, so the path cannot leave runs/backtests
			const v = readRunValue(ctx.home, p.runId, p.pointer);
			if (v === undefined) throw miss();
			return v;
		}
		default:
			throw miss();
	}
}
