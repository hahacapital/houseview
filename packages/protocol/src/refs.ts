export type Ref = string;

export type RefParts =
	| {
			kind: "series";
			seriesId: string;
			obsDate: string;
			vintage: string;
			asOf: string;
	  }
	| {
			kind: "pos";
			accountId: string;
			stateDate: string;
			symbol: string;
			field: "units" | "price" | "costBasis";
	  }
	| { kind: "cash"; accountId: string; stateDate: string }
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
	| {
			kind: "chg";
			from: string;
			to: string;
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
	| { kind: "bt"; runId: string; pointer: string };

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
	switch (p.kind) {
		case "series":
			return `series:${enc(p.seriesId)}:${enc(p.obsDate)}:${enc(p.vintage)}@${enc(p.asOf)}`;
		case "pos":
			return `pos:${enc(p.accountId)}:${enc(p.stateDate)}:${enc(p.symbol)}:${p.field}`;
		case "cash":
			return `cash:${enc(p.accountId)}:${enc(p.stateDate)}`;
		case "pf":
			return `pf:${enc(p.asOf)}:${p.symbol === null ? "" : enc(p.symbol)}:${p.field}`;
		case "chg":
			return `chg:${enc(p.from)}:${enc(p.to)}:${enc(p.symbol)}:${p.field}`;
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
		case "pos":
			need(5);
			return {
				kind,
				accountId: dec(parts[1] as string),
				stateDate: dec(parts[2] as string),
				symbol: dec(parts[3] as string),
				field: oneOf(
					parts[4] as string,
					["units", "price", "costBasis"] as const,
				),
			};
		case "cash":
			need(3);
			return {
				kind,
				accountId: dec(parts[1] as string),
				stateDate: dec(parts[2] as string),
			};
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
		case "chg":
			need(5);
			return {
				kind,
				from: dec(parts[1] as string),
				to: dec(parts[2] as string),
				symbol: dec(parts[3] as string),
				field: oneOf(parts[4] as string, ["unitsDelta", "valueDelta"] as const),
			};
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
		default:
			throw new Error("invalid ref: unknown kind");
	}
}
