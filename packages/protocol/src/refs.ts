export type Ref = string;

export type RefParts =
	| {
			kind: "series";
			seriesId: string;
			obsDate: string;
			vintage: string;
			asOf: string;
	  }
	/**
	 * `ver` is the syncedAt of the snapshot version read, encoded as
	 * `<stateDate>@<ver>`. null is the unversioned format, which resolves to
	 * the day's newest version and so may drift after a later same-day sync.
	 */
	| {
			kind: "pos";
			accountId: string;
			stateDate: string;
			ver: string | null;
			symbol: string;
			field: "units" | "price" | "costBasis";
	  }
	| { kind: "cash"; accountId: string; stateDate: string; ver: string | null }
	| {
			kind: "pf";
			asOf: string;
			symbol: string | null;
			field:
				| "units"
				| "marketValue"
				| "costValue"
				| "unrealizedPnl"
				| "weight"
				| "totalValue"
				| "cash";
	  }
	/**
	 * `fromAsOf`/`toAsOf` are the instants the two portfolios were read at,
	 * encoded as `<from>@<fromAsOf>:<to>@<toAsOf>`. Both null is the unpinned
	 * format, which re-derives (and re-clamps) them and so may drift.
	 */
	| {
			kind: "chg";
			from: string;
			fromAsOf: string | null;
			to: string;
			toAsOf: string | null;
			symbol: string;
			field: "unitsDelta" | "valueDelta";
	  }
	| {
			kind: "txn";
			accountId: string;
			transactionId: string;
			field: "units" | "price" | "amount" | "fee";
	  }
	| {
			kind: "rec";
			checkedAt: string;
			index: number;
			issue: number;
			field: "expected" | "actual" | "delta";
	  }
	| { kind: "cal"; eventId: string; field: "epsForecast"; asOf: string }
	| { kind: "news"; newsId: string }
	/** A value in a backtest run record: `pointer` is an RFC 6901 JSON pointer into it. */
	| { kind: "bt"; runId: string; pointer: string }
	/**
	 * Unattended-run spend in a local month (plan 6 F3), encoded as
	 * `spend:<month>[@<asOf>]:<field>[.<key>]`. `asOf` pins the attempts
	 * counted to those ended by then; null counts every attempt so far, so
	 * it grows while the month runs. `key` names the kind or harness of the
	 * by_kind / by_harness fields.
	 */
	| {
			kind: "spend";
			month: string;
			asOf: string | null;
			field: SpendField;
			key: string | null;
	  };

export const SPEND_FIELDS = [
	"total_usd",
	"runs",
	"cap_usd",
	"remaining_usd",
	"by_kind",
	"by_harness",
] as const;
export type SpendField = (typeof SPEND_FIELDS)[number];
const SPEND_KEYED: readonly SpendField[] = ["by_kind", "by_harness"];

/** A local calendar month, YYYY-MM. */
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function checkSpend(month: string, field: SpendField, key: string | null) {
	if (!MONTH_RE.test(month)) throw new Error("invalid ref: bad month");
	if (SPEND_KEYED.includes(field) !== (key !== null) || key === "")
		throw new Error(`invalid ref: spend ${field} key`);
}

/** A backtest run id: 16 lowercase hex digits (also the record's file name). */
export const RUN_ID_RE = /^[0-9a-f]{16}$/;

function checkBt(runId: string, pointer: string): void {
	if (!RUN_ID_RE.test(runId)) throw new Error("invalid ref: bad run id");
	if (pointer !== "" && !pointer.startsWith("/"))
		throw new Error("invalid ref: bad pointer");
}

const enc = encodeURIComponent;

function dec(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		throw new Error("invalid ref: bad escape");
	}
}

/** `<v>` or `<v>@<at>`; enc() escapes "@", so a raw "@" is always the separator. */
function withAt(v: string, at: string | null): string {
	if (at === "") throw new Error("invalid ref: empty version");
	return at === null ? enc(v) : `${enc(v)}@${enc(at)}`;
}

function splitAt(seg: string): [string, string | null] {
	const i = seg.indexOf("@");
	if (i < 0) return [dec(seg), null];
	const at = dec(seg.slice(i + 1));
	if (at === "") throw new Error("invalid ref: empty version");
	return [dec(seg.slice(0, i)), at];
}

function checkChgInstants(fromAsOf: string | null, toAsOf: string | null) {
	if ((fromAsOf === null) !== (toAsOf === null))
		throw new Error("invalid ref: chg pins both instants or neither");
}

function oneOf<T extends string>(v: string, allowed: readonly T[]): T {
	if (!(allowed as readonly string[]).includes(v))
		throw new Error(`invalid ref: bad field ${v}`);
	return v as T;
}

export function makeRef(p: RefParts): Ref {
	if (p.kind === "pf" && p.symbol === "")
		throw new Error("invalid ref: empty pf symbol");
	if (
		p.kind === "rec" &&
		!(
			Number.isInteger(p.index) &&
			p.index >= 0 &&
			Number.isInteger(p.issue) &&
			p.issue >= 0
		)
	)
		throw new Error(
			"invalid ref: rec index and issue must be non-negative integers",
		);
	if (p.kind === "bt") checkBt(p.runId, p.pointer);
	if (p.kind === "chg") checkChgInstants(p.fromAsOf, p.toAsOf);
	if (p.kind === "spend") checkSpend(p.month, p.field, p.key);
	switch (p.kind) {
		case "series":
			return `series:${enc(p.seriesId)}:${enc(p.obsDate)}:${enc(p.vintage)}@${enc(p.asOf)}`;
		case "pos":
			return `pos:${enc(p.accountId)}:${withAt(p.stateDate, p.ver)}:${enc(p.symbol)}:${p.field}`;
		case "cash":
			return `cash:${enc(p.accountId)}:${withAt(p.stateDate, p.ver)}`;
		case "pf":
			return `pf:${enc(p.asOf)}:${p.symbol === null ? "" : enc(p.symbol)}:${p.field}`;
		case "chg":
			return `chg:${withAt(p.from, p.fromAsOf)}:${withAt(p.to, p.toAsOf)}:${enc(p.symbol)}:${p.field}`;
		case "txn":
			return `txn:${enc(p.accountId)}:${enc(p.transactionId)}:${p.field}`;
		case "rec":
			return `rec:${enc(p.checkedAt)}:${p.index}:${p.issue}:${p.field}`;
		case "cal":
			return `cal:${enc(p.eventId)}:${p.field}:${enc(p.asOf)}`;
		case "news":
			return `news:${enc(p.newsId)}`;
		case "bt":
			return `bt:${p.runId}:${enc(p.pointer)}`;
		case "spend":
			return `spend:${withAt(p.month, p.asOf)}:${p.field}${p.key === null ? "" : `.${enc(p.key)}`}`;
	}
}

export function parseRef(r: Ref): RefParts {
	const parts = r.split(":");
	const kind = parts[0];
	const need = (n: number) => {
		if (parts.length !== n)
			throw new Error(`invalid ref: ${kind} expects ${n - 1} segments`);
	};
	switch (kind) {
		case "series": {
			// series:<id>:<obsDate>:<vintage>@<asOf>
			need(4);
			const tail = parts[3] as string;
			const at = tail.indexOf("@");
			if (at < 0) throw new Error("invalid ref: series missing @");
			return {
				kind,
				seriesId: dec(parts[1] as string),
				obsDate: dec(parts[2] as string),
				vintage: dec(tail.slice(0, at)),
				asOf: dec(tail.slice(at + 1)),
			};
		}
		case "pos": {
			// pos:<acc>:<stateDate>[@<ver>]:<SYM>:<field>
			need(5);
			const [stateDate, ver] = splitAt(parts[2] as string);
			return {
				kind,
				accountId: dec(parts[1] as string),
				stateDate,
				ver,
				symbol: dec(parts[3] as string),
				field: oneOf(
					parts[4] as string,
					["units", "price", "costBasis"] as const,
				),
			};
		}
		case "cash": {
			// cash:<acc>:<stateDate>[@<ver>]
			need(3);
			const [stateDate, ver] = splitAt(parts[2] as string);
			return {
				kind,
				accountId: dec(parts[1] as string),
				stateDate,
				ver,
			};
		}
		case "pf":
			need(4);
			return {
				kind,
				asOf: dec(parts[1] as string),
				symbol: parts[2] === "" ? null : dec(parts[2] as string),
				field: oneOf(
					parts[3] as string,
					[
						"units",
						"marketValue",
						"costValue",
						"unrealizedPnl",
						"weight",
						"totalValue",
						"cash",
					] as const,
				),
			};
		case "chg": {
			// chg:<from>[@<fromAsOf>]:<to>[@<toAsOf>]:<SYM>:<field>
			need(5);
			const [from, fromAsOf] = splitAt(parts[1] as string);
			const [to, toAsOf] = splitAt(parts[2] as string);
			checkChgInstants(fromAsOf, toAsOf);
			return {
				kind,
				from,
				fromAsOf,
				to,
				toAsOf,
				symbol: dec(parts[3] as string),
				field: oneOf(parts[4] as string, ["unitsDelta", "valueDelta"] as const),
			};
		}
		case "txn":
			need(4);
			return {
				kind,
				accountId: dec(parts[1] as string),
				transactionId: dec(parts[2] as string),
				field: oneOf(
					parts[3] as string,
					["units", "price", "amount", "fee"] as const,
				),
			};
		case "rec": {
			need(5);
			if (!/^\d+$/.test(parts[2] as string))
				throw new Error("invalid ref: bad index");
			if (!/^\d+$/.test(parts[3] as string))
				throw new Error("invalid ref: bad issue");
			return {
				kind,
				checkedAt: dec(parts[1] as string),
				index: Number(parts[2]),
				issue: Number(parts[3]),
				field: oneOf(
					parts[4] as string,
					["expected", "actual", "delta"] as const,
				),
			};
		}
		case "cal":
			need(4);
			return {
				kind,
				eventId: dec(parts[1] as string),
				field: oneOf(parts[2] as string, ["epsForecast"] as const),
				asOf: dec(parts[3] as string),
			};
		case "news":
			need(2);
			return { kind, newsId: dec(parts[1] as string) };
		case "bt": {
			need(3);
			const runId = parts[1] as string;
			const pointer = dec(parts[2] as string);
			checkBt(runId, pointer);
			return { kind, runId, pointer };
		}
		case "spend": {
			// spend:<month>[@<asOf>]:<field>[.<key>]
			need(3);
			const [month, asOf] = splitAt(parts[1] as string);
			const seg = parts[2] as string;
			const dot = seg.indexOf(".");
			const field = oneOf(dot < 0 ? seg : seg.slice(0, dot), SPEND_FIELDS);
			const key = dot < 0 ? null : dec(seg.slice(dot + 1));
			checkSpend(month, field, key);
			return { kind, month, asOf, field, key };
		}
		default:
			throw new Error("invalid ref: unknown kind");
	}
}
