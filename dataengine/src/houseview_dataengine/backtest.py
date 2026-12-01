"""Single-asset long/flat backtest with next-open execution.

Data: only rows with available_at <= as_of are read (pit_rows.sql). The signal is evaluated point in
time on each trading day (evaluate.py). Execution and valuation use the asset's raw (unadjusted) open
and close as seen at as_of (latest vintage): execution prices are historical facts, not signals.

Day loop, for each trading day d in [period.start, period.end] (days on which the asset has a close):
1. Before the open: shares *= product of split ratios with previous day < ex-date <= d.
2. At the open: a pending order fills at open_raw(d) if d has a valid open (finite and > 0). A pending
   order on a day without a valid open waits for the next trading day with one.
     buy:  price = open x (1 + slippage); shares = cash / (price x (1 + fee)); cash = 0
           (all cash: notional = cash / (1 + fee), fee = notional x fee)
     sell: price = open x (1 - slippage); cash = shares x price - shares x price x fee
3. At the close: equity = cash + shares x close_raw(d). A missing close carries the last valid close
   forward, divided by the split ratios between its date and d.
4. Decision at the close (orders are re-decided every close, so an unfilled order is cancelled when the
   signal reverses before it fills): flat and signal true -> pending buy; long and signal false ->
   pending sell; otherwise no pending order. An order decided on the last day never fills.

Benchmark (buy and hold) is the same loop with the signal true on every day: it buys at the first valid
open after the first trading day, pays the buy costs once and is never sold.

Each trade is reported on one share basis, the one at its exit date (for an open trade, the last day):
shares are the shares held then (after any splits during the trade); entry_price is the raw entry fill
(including slippage) divided by the split ratios with entry_date < ex-date <= exit date, so it is split-adjusted
to the exit date; exit_price is the raw exit fill. Hence shares x entry_price x (1 + fee) = cash committed
and shares x exit_price x (1 - fee) = proceeds. pnl and return are after all costs, return = pnl / cash
committed at entry. An open trade is valued at the last close without exit costs.
"""

import json
import math
import re
import sqlite3
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any

from . import db, metrics, pit
from .evaluate import EvalResult, evaluate
from .expr import ExprError, Node, Source, is_boolean, parse, sources
from .rpc import clean

INITIAL_CASH = 10000.0
MIN_TRADES = 20  # fewer closed trades than this -> the sample-size warning
_SAMPLE_WARNING = "样本太少：只有 {} 笔交易，结论不可靠"
_SAMPLE_RE = re.compile(re.escape(_SAMPLE_WARNING).replace(re.escape("{}"), "[0-9]+"))
VALUES = {
    "entry": "signal_true",
    "exit": "signal_false",
    "execution": "next_open",
    "benchmark": "buy_and_hold",
}
DEFAULT_COSTS = {"fee_bps": 1, "slippage_bps": 5}
REQUIRED = ("asset", "signal", "period")
OPTIONAL = (*VALUES, "costs", "params")
_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_INSTANT = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")
_SYMBOL = re.compile(r"[A-Za-z0-9.^=_-]{1,32}")


class RuleError(Exception):
    """Invalid rule or request; the message is shown to the caller (JSON-RPC -32602)."""


@dataclass(frozen=True)
class Rule:
    asset: str
    node: Node
    fee: float  # fraction, fee_bps / 1e4
    slippage: float  # fraction, slippage_bps / 1e4
    start: str
    end: str


def _fields(
    obj: Any, name: str, required: Sequence[str], optional: Sequence[str], prefix: str = ""
) -> dict:
    """obj must be an object with all required keys and no keys outside required + optional."""
    if not isinstance(obj, dict):
        raise RuleError(f"{name} must be an object")
    for k in obj:
        if k not in required and k not in optional:
            raise RuleError(f"unknown field: {prefix}{k}")
    for k in required:
        if k not in obj:
            raise RuleError(f"missing field: {prefix}{k}")
    return obj


def _number(v: Any) -> bool:
    return isinstance(v, int | float) and not isinstance(v, bool) and math.isfinite(v)


def _date(v: Any, name: str) -> str:
    try:
        if isinstance(v, str) and _DATE.fullmatch(v):
            date.fromisoformat(v)
            return v
    except ValueError:
        pass
    raise RuleError(f"{name} must be a date YYYY-MM-DD")


def _signal_error(e: ExprError) -> RuleError:
    return RuleError(f"signal error at {e.pos}: {e.message}")


def request(params: Any) -> tuple[Any, Any]:
    """(rule, as_of) from backtest_run's JSON-RPC params; raises RuleError."""
    p = _fields(params, "params", ("rule", "as_of"), ())
    return p["rule"], p["as_of"]


def check_as_of(as_of: Any) -> str:
    try:
        if not (isinstance(as_of, str) and _INSTANT.fullmatch(as_of)):
            raise ValueError
        datetime.strptime(as_of, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError:
        raise RuleError("as_of must be a timestamp YYYY-MM-DDTHH:MM:SSZ") from None
    return as_of


def check_asset(asset: Any) -> str:
    if not (isinstance(asset, str) and _SYMBOL.fullmatch(asset)):
        raise RuleError("asset must be a symbol of 1-32 letters, digits or . ^ = _ -")
    return asset


def check_signal(signal: Any, params: Any) -> Node:
    """Parse a boolean signal with {name} params substituted; raises RuleError."""
    if not isinstance(params, dict):
        raise RuleError("params must be an object")
    for k, v in params.items():
        if not _number(v):
            raise RuleError(f"params.{k} must be a finite number")
    if not isinstance(signal, str):
        raise RuleError("signal must be a string")
    try:
        node = parse(signal, params)
    except ExprError as e:
        raise _signal_error(e) from None
    if not is_boolean(node):
        raise RuleError("signal must be a boolean expression (a comparison or and/or/not)")
    return node


def validate(rule: Any, as_of: Any) -> Rule:
    """Check the rule against the v1 rule shape; raises RuleError with an English message."""
    check_as_of(as_of)
    rule = _fields(rule, "rule", REQUIRED, OPTIONAL)
    asset = check_asset(rule["asset"])
    for k, allowed in VALUES.items():
        if k in rule and rule[k] != allowed:
            raise RuleError(f'{k} must be "{allowed}"')
    costs = {
        **DEFAULT_COSTS,
        **_fields(rule.get("costs", {}), "costs", (), tuple(DEFAULT_COSTS), "costs."),
    }
    for k, v in costs.items():
        if not (_number(v) and 0 <= v <= 100):
            raise RuleError(f"costs.{k} must be a number between 0 and 100")
    period = _fields(rule["period"], "period", ("start", "end"), (), "period.")
    start = _date(period["start"], "period.start")
    end = _date(period["end"], "period.end")
    if start >= end:
        raise RuleError("period.start must be before period.end")
    if end > as_of[:10]:
        raise RuleError(f"period.end must not be after {as_of[:10]} (data cutoff)")
    node = check_signal(rule["signal"], rule.get("params", {}))
    return Rule(
        asset=asset,
        node=node,
        fee=costs["fee_bps"] / 1e4,
        slippage=costs["slippage_bps"] / 1e4,
        start=start,
        end=end,
    )


def _kind(con: sqlite3.Connection, sym: str) -> str:
    try:
        return pit.asset_kind(sym, con)
    except pit.UnknownSource:
        raise RuleError(f"unknown asset: {sym}") from None


def _require(con: sqlite3.Connection, series_id: str) -> None:
    if not pit.series_exists(con, series_id):
        raise RuleError(f"unknown series: {series_id}")


def _valid(v: float | None) -> bool:
    return v is not None and math.isfinite(v) and v > 0


@dataclass
class _Sim:
    equity: list[float]
    held: list[bool]
    trades: list[dict]


def _simulate(
    days: list[date],
    signal: Sequence[bool],
    opens: dict[str, float | None],
    closes: list[tuple[str, float]],
    splits: list[tuple[str, float]],
    fee: float,
    slippage: float,
) -> _Sim:
    """Run the day loop described in the module docstring. closes: valid (date, raw close), sorted."""
    cash, shares, long = INITIAL_CASH, 0.0, False
    pending: str | None = None
    entry: dict = {}
    sim = _Sim([], [], [])
    ci, last_close = 0, None  # pointer into closes, last (date, close) with date <= d
    prev: str | None = None
    for i, d in enumerate(days):
        ds = d.isoformat()
        if long and prev is not None:
            shares *= pit.split_factor_between(splits, prev, ds)
        o = opens.get(ds)
        if pending is not None and _valid(o):
            assert o is not None
            if pending == "buy":
                price = o * (1 + slippage)
                entry = {"entry_date": ds, "entry_price": price, "cash": cash}
                shares = cash / (price * (1 + fee))
                cash, long = 0.0, True
            else:
                price = o * (1 - slippage)
                notional = shares * price
                cash = notional - notional * fee
                pnl = cash - entry["cash"]
                sim.trades.append(_trade(entry, ds, ds, price, shares, pnl, splits))
                shares, long = 0.0, False
            pending = None
        while ci < len(closes) and closes[ci][0] <= ds:
            last_close = closes[ci]
            ci += 1
        if long:
            if last_close is None:
                px = math.nan
            else:
                px = last_close[1] / pit.split_factor_between(splits, last_close[0], ds)
            value = shares * px
        else:
            value = cash
        sim.equity.append(value)
        sim.held.append(long)
        if not long and signal[i]:
            pending = "buy"
        elif long and not signal[i]:
            pending = "sell"
        else:
            pending = None
        prev = ds
    if long:
        pnl = sim.equity[-1] - entry["cash"]
        sim.trades.append(_trade(entry, days[-1].isoformat(), None, None, shares, pnl, splits))
    return sim


def _trade(
    entry: dict,
    basis: str,
    exit_date: str | None,
    exit_price: float | None,
    shares: float,
    pnl: float,
    splits: list[tuple[str, float]],
) -> dict:
    """basis: the exit date, or the last day for an open trade; entry_price is adjusted to it."""
    adj = pit.split_factor_between(splits, entry["entry_date"], basis)
    return {
        "entry_date": entry["entry_date"],
        "entry_price": entry["entry_price"] / adj,
        "exit_date": exit_date,
        "exit_price": exit_price,
        "shares": shares,
        "pnl": pnl,
        "return": pnl / entry["cash"],
        "open": exit_date is None,
    }


@dataclass
class Context:
    """Rows and point-in-time sources for one asset, signal and as_of, read from the database once.

    A context is reused across parameter combinations and periods (backtest_sweep): parameters only change
    numbers and window sizes, never which sources a signal reads, and PitSource caches its views.
    """

    asset: str
    kind: str
    close_id: str
    signal_ids: set[str]
    all_ids: list[str]
    by_id: dict[str, list]
    sources: dict[Source, pit.PitSource]
    revised: set[str]
    view: dict[str, list[tuple[str, float | None]]]  # latest vintage of every obs_date at as_of
    opens: dict[str, float | None]
    closes: list[tuple[str, float]]  # valid raw closes, sorted
    splits: list[tuple[str, float]]


def build_context(
    conn: sqlite3.Connection, asset: str, node: Node, as_of: str, *, execution: bool = True
) -> Context:
    """Load every row the signal (and, with execution, the fills) needs; raises RuleError on unknown ids."""
    kind = _kind(conn, asset)
    open_id = pit.source_ids("open", asset, kind)[0]
    close_id, *split_ids = pit.source_ids("close", asset, kind)  # equity: + the split series
    if execution:
        _require(conn, open_id)

    try:
        srcs = sources(node)
    except RecursionError:
        raise RuleError("signal error at 0: expression too deep") from None
    src_ids: dict[Source, list[str]] = {}
    for s in srcs:
        if s.fn == "series":
            _require(conn, s.arg)
            src_ids[s] = [s.arg]
        else:
            ids = pit.source_ids(s.fn, s.arg, kind if s.arg == asset else _kind(conn, s.arg))
            _require(conn, ids[0])
            src_ids[s] = ids
    signal_ids = {i for ids in src_ids.values() for i in ids}
    all_ids = sorted(signal_ids | {close_id, *split_ids} | ({open_id} if execution else set()))
    rows = conn.execute(
        db.sql("pit_rows.sql"), {"ids": json.dumps(all_ids), "as_of": as_of}
    ).fetchall()
    by_id: dict[str, list] = {i: [] for i in all_ids}
    for row in rows:
        by_id[row[0]].append(row)
    view = pit.view_at(rows, as_of)
    return Context(
        asset=asset,
        kind=kind,
        close_id=close_id,
        signal_ids=signal_ids,
        all_ids=all_ids,
        by_id=by_id,
        sources={
            s: pit.PitSource(s, [x for i in ids for x in by_id[i]]) for s, ids in src_ids.items()
        },
        revised={i for i in all_ids if _revised(by_id[i])},
        view=view,
        opens=dict(view.get(open_id, [])),
        closes=[(d, float(v)) for d, v in view.get(close_id, []) if _valid(v)],
        splits=[(ex, float(v)) for i in split_ids for ex, v in view.get(i, []) if _valid(v)],
    )


def evaluate_signal(ctx: Context, node: Node, days: list[date]) -> EvalResult:
    try:
        return evaluate(node, ctx.sources, days, ctx.kind)
    except ExprError as e:
        raise _signal_error(e) from None


def period_days(ctx: Context, start: str, end: str) -> list[date]:
    """The asset's trading days in [start, end]; raises RuleError when there are none."""
    days = pit.trading_days(ctx.kind, ctx.asset, start, end, ctx.by_id[ctx.close_id])
    if not days:
        raise RuleError(f"no trading days for {ctx.asset} between {start} and {end}")
    return days


def run_period(
    ctx: Context,
    node: Node,
    start: str,
    end: str,
    fee: float,
    slippage: float,
    *,
    benchmark: bool = True,
) -> dict:
    """Backtest node over trading days in [start, end], starting from INITIAL_CASH. Not cleaned (NaN kept).

    Keys: days, warmup_end, metrics, benchmark, trades, equity, benchmark_equity, warnings. Without
    benchmark the two benchmark keys are left out.
    """
    days = period_days(ctx, start, end)
    ev = evaluate_signal(ctx, node, days)
    px = (ctx.opens, ctx.closes, ctx.splits, fee, slippage)
    strat = _simulate(days, ev.signal, *px)
    closed = [t["pnl"] for t in strat.trades if not t["open"]]
    strat_metrics = metrics.summary(days, strat.equity, strat.held, closed, ctx.kind)
    warnings = []
    if len(closed) < MIN_TRADES:
        warnings.append(sample_warning(len(closed)))
    warnings += [
        f"序列 {i} 有修订，已按每天当时能看到的版本计算"
        for i in sorted(ctx.revised & ctx.signal_ids)
    ]
    out: dict = {
        "days": len(days),
        "warmup_end": ev.warmup_end.isoformat() if ev.warmup_end else None,
        "metrics": strat_metrics,
    }
    if benchmark:
        if len(days) >= 2:
            bench = _simulate(days, [True] * len(days), *px)
            out["benchmark"] = metrics.summary(days, bench.equity, bench.held, [], ctx.kind)
            bench_equity = _curve(days, bench.equity)
        else:
            out["benchmark"] = {**dict.fromkeys(strat_metrics), "trades": 0}
            bench_equity = []
    out["trades"] = strat.trades
    out["equity"] = _curve(days, strat.equity)
    if benchmark:
        out["benchmark_equity"] = bench_equity
    out["warnings"] = warnings
    return out


def sample_warning(n: int) -> str:
    return _SAMPLE_WARNING.format(n)


def is_sample_warning(w: str) -> bool:
    return _SAMPLE_RE.fullmatch(w) is not None


def _data_notes(conn: sqlite3.Connection, ctx: Context, start: str, end: str) -> list[dict]:
    data = []
    for i in ctx.all_ids:
        if not pit.series_exists(conn, i):
            continue  # e.g. a split series for a stock that never split
        meta = conn.execute(
            "SELECT source, release_lag, connector_hash FROM series WHERE id = ?", (i,)
        ).fetchone() or (None, None, None)
        obs = [d for d, v in ctx.view.get(i, []) if v is not None and math.isfinite(v)]
        obs = [d for d in obs if start <= d <= end]
        data.append(
            {
                "id": i,
                "source": meta[0],
                "first_obs": obs[0] if obs else None,
                "last_obs": obs[-1] if obs else None,
                "release_lag": meta[1],
                "revised": i in ctx.revised,
                "connector_hash": meta[2] or None,
            }
        )
    return data


def run_backtest(conn: sqlite3.Connection, rule: dict, as_of: str) -> dict:
    """Backtest rule using only rows with available_at <= as_of. Raises RuleError on bad input."""
    r = validate(rule, as_of)
    ctx = build_context(conn, r.asset, r.node, as_of)
    res = run_period(ctx, r.node, r.start, r.end, r.fee, r.slippage)
    return clean(
        {
            "asset": r.asset,
            "kind": ctx.kind,
            "period": {"start": r.start, "end": r.end},
            **res,
            "data": _data_notes(conn, ctx, r.start, r.end),
        }
    )


def _curve(days: list[date], values: list[float]) -> list[dict]:
    return [{"date": d.isoformat(), "value": v} for d, v in zip(days, values, strict=True)]


def _revised(rows: list) -> bool:
    """True when some obs_date has more than one vintage among the given rows."""
    seen = set()
    for row in rows:
        if row[1] in seen:
            return True
        seen.add(row[1])
    return False
