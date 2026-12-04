import { decimalString, parseRef, zUtc } from "@houseview/protocol";
import type { Decimal } from "decimal.js";
import { capOf, spendTotals, spendValue, spendZone } from "../runner/spend.js";
import { isoUtc } from "../time.js";
import { readRunValue } from "./backtest.js";
import type { ToolContext } from "./context.js";
import { clean, MAX_TITLE } from "./data.js";
import {
	type ChangeView,
	changesAt,
	portfolioChanges,
	portfolioGet,
} from "./portfolio.js";

export class RefNotFound extends Error {
	constructor(ref: string) {
		super(`ref not found: ${ref}`);
		this.name = "RefNotFound";
	}
}

const str = (d: Decimal | null): string | null =>
	d === null ? null : decimalString(d);

const version = (ver: string | null) => (ver === null ? {} : { version: ver });

/** Recomputes the value a ref points at, from the ledger, stores or run records. */
export function resolveRef(
	ctx: ToolContext,
	ref: string,
): string | number | null {
	const p = parseRef(ref);
	const miss = () => new RefNotFound(ref);
	switch (p.kind) {
		// An unversioned pos/cash ref (ver null, written before snapshots were
		// versioned) reads the day's newest version: it may drift if the day
		// was synced again after the answer that cited it.
		case "pos": {
			const snap = ctx.ledger
				.readSnapshot(p.stateDate, version(p.ver))
				?.find((s) => s.accountId === p.accountId);
			const pos = snap?.positions.find((x) => x.symbol === p.symbol);
			if (pos === undefined) throw miss();
			return str(pos[p.field]);
		}
		case "cash": {
			const snap = ctx.ledger
				.readSnapshot(p.stateDate, version(p.ver))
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
			let changes: ChangeView[];
			if (p.fromAsOf !== null && p.toAsOf !== null) {
				// Pinned: read the two portfolios at exactly those instants. An
				// instant after now was never handed out and could still change.
				const now = isoUtc(ctx.clock());
				for (const t of [p.fromAsOf, p.toAsOf])
					if (!zUtc.safeParse(t).success || t > now) throw miss();
				changes = changesAt(ctx, {
					from: p.from,
					fromAsOf: p.fromAsOf,
					to: p.to,
					toAsOf: p.toAsOf,
				});
			} else {
				// Unpinned (older) format: re-derives and re-clamps both instants
				// from the dates, so it may drift.
				changes = portfolioChanges(ctx, { from: p.from, to: p.to }).changes;
			}
			const c = changes.find((x) => x.symbol === p.symbol);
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
		case "spend": {
			// Attempts ended by asOf (unpinned: by now, so it grows during the
			// month). The month is read in the current schedules zone, and
			// cap_usd / remaining_usd use the current limits.yaml: changing
			// either after the answer makes those numbers drift.
			const svc = ctx.services;
			if (svc === undefined) throw miss();
			const now = isoUtc(ctx.clock());
			if (p.asOf !== null && (!zUtc.safeParse(p.asOf).success || p.asOf > now))
				throw miss();
			const t = spendTotals(svc.state, {
				month: p.month,
				tz: spendZone(svc),
				asOf: p.asOf ?? now,
				cap: capOf(svc.config?.config()),
			});
			const v = spendValue(t, p.field, p.key);
			if (v === null) throw miss();
			return v;
		}
		default:
			throw miss();
	}
}
