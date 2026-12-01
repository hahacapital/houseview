"""Parameter sweep with a train/test split (backtest_sweep) and current signal evaluation (signals_eval).

Both reuse the backtest machinery: rows and point-in-time sources are loaded once (backtest.Context) and
the signal is evaluated by the same evaluator (evaluate.py).

Sweep:
- grid {param: [numbers]} expands to the Cartesian product of the values, parameter names sorted,
  each list in the given order (the last name varies fastest); at most MAX_COMBINATIONS combinations.
  rule.params supplies defaults, grid values override them; every grid key must appear in the signal.
- train = trading days in [period.start, train_end], test = (train_end, period.end], i.e. the test period
  starts on the calendar day after train_end. Each period starts from INITIAL_CASH and is exactly what
  run_backtest returns for that period; signals in the test period see the history before it, as any
  point-in-time evaluation does.
- best = highest train sharpe; NaN/None ranks last; ties go to the earlier combination.
- test_sharpe_same_sign_fraction = share of combinations (null test sharpe excluded) whose test sharpe
  has the same sign (> 0, < 0 or == 0) as best's; null when best's test sharpe is null.
- warnings: the sample-size warning for the best combination's test trades when fewer than 20, then its
  other train and test warnings (deduplicated, in order); the train sample-size warning is dropped.
- errors: a train or test period without trading days names the period ("train period: ..."); a
  signal error that comes from one combination names it ("combination {n: 2.5}: signal error at ...").
"""

import itertools
import json
import math
import sqlite3
from datetime import date, timedelta
from typing import Any

from . import backtest as bt
from . import pit
from .backtest import MIN_TRADES, RuleError
from .expr import param_names
from .rpc import clean

MAX_COMBINATIONS = 200


# ---- backtest_sweep ----


def sweep_request(params: Any) -> tuple[Any, Any, Any, Any]:
    """(rule, grid, split, as_of) from backtest_sweep's JSON-RPC params; raises RuleError."""
    p = bt._fields(params, "params", ("rule", "grid", "split", "as_of"), ())
    return p["rule"], p["grid"], p["split"], p["as_of"]


def _grid(grid: Any) -> list[dict[str, float]]:
    """The combinations, in expansion order; raises RuleError."""
    if not isinstance(grid, dict):
        raise RuleError("grid must be an object")
    if not grid:
        raise RuleError("grid must have at least one parameter")
    for k, values in grid.items():
        if not (isinstance(values, list) and values and all(bt._number(v) for v in values)):
            raise RuleError(f"grid.{k} must be a non-empty list of numbers")
    n = math.prod(len(v) for v in grid.values())
    if n > MAX_COMBINATIONS:
        raise RuleError(f"grid too large: {n} > {MAX_COMBINATIONS}")
    keys = sorted(grid)
    return [
        dict(zip(keys, combo, strict=True)) for combo in itertools.product(*(grid[k] for k in keys))
    ]


def _combination_error(combo: dict[str, float], e: RuleError) -> RuleError:
    """A signal error caused by one grid combination, prefixed with it, e.g. "combination {n: 2.5}: ...".
    Other errors do not depend on the combination and pass through unchanged."""
    msg = str(e)
    if not msg.startswith("signal error"):
        return e
    shown = ", ".join(f"{k}: {json.dumps(v)}" for k, v in combo.items())
    return RuleError(f"combination {{{shown}}}: {msg}")


def best_index(sharpes: list[float | None]) -> int:
    """Index of the highest sharpe; NaN/None rank last; ties -> the earliest index."""

    def key(i: int) -> tuple[int, float, int]:
        s = sharpes[i]
        if s is None or math.isnan(s):
            return (1, 0.0, i)
        return (0, -s, i)

    return min(range(len(sharpes)), key=key)


def _sign(x: float) -> int:
    return (x > 0) - (x < 0)


def same_sign_fraction(test_sharpes: list[float | None], best: int) -> float | None:
    """Share of non-null test sharpes with the same sign (+, -, 0) as test_sharpes[best]."""
    defined = [s for s in test_sharpes if s is not None and not math.isnan(s)]
    ref = test_sharpes[best]
    if ref is None or math.isnan(ref) or not defined:
        return None
    return sum(1 for s in defined if _sign(s) == _sign(ref)) / len(defined)


def merge_warnings(train: list[str], test: list[str], test_trades: int) -> list[str]:
    """The test period's sample-size warning (if any) first, then the other train and test warnings,
    deduplicated in order. Both periods' own sample-size warnings are dropped."""
    out = [bt.sample_warning(test_trades)] if test_trades < MIN_TRADES else []
    for w in [*train, *test]:
        if not bt.is_sample_warning(w) and w not in out:
            out.append(w)
    return out


def run_sweep(conn: sqlite3.Connection, rule: Any, grid: Any, split: Any, as_of: Any) -> dict:
    """Backtest every grid combination on the train and test periods. Raises RuleError on bad input."""
    combos = _grid(grid)
    if not isinstance(rule, dict):
        raise RuleError("rule must be an object")
    defaults = rule.get("params", {})
    if not isinstance(defaults, dict):
        raise RuleError("params must be an object")
    rules = []
    for i, combo in enumerate(combos):
        try:
            r = bt.validate({**rule, "params": {**defaults, **combo}}, as_of)
        except RuleError as e:
            raise _combination_error(combo, e) from None
        if i == 0:  # validate parsed the signal, so param_names cannot fail
            used = set(param_names(rule["signal"]))
            for k in sorted(combo):
                if k not in used:
                    raise RuleError(f"grid key not used in signal: {k}")
        rules.append(r)

    split = bt._fields(split, "split", ("train_end",), (), "split.")
    train_end = bt._date(split["train_end"], "split.train_end")
    first = rules[0]
    if not first.start <= train_end < first.end:
        raise RuleError("split.train_end must satisfy period.start <= train_end < period.end")
    test_start = (date.fromisoformat(train_end) + timedelta(days=1)).isoformat()

    ctx = bt.build_context(conn, first.asset, first.node, as_of)
    for name, start, end in (("train", first.start, train_end), ("test", test_start, first.end)):
        try:
            bt.period_days(ctx, start, end)
        except RuleError as e:
            raise RuleError(f"{name} period: {e}") from None
    rows = []
    results = []
    for combo, r in zip(combos, rules, strict=True):
        try:
            train = bt.run_period(
                ctx, r.node, r.start, train_end, r.fee, r.slippage, benchmark=False
            )
            test = bt.run_period(ctx, r.node, test_start, r.end, r.fee, r.slippage, benchmark=False)
        except RuleError as e:
            raise _combination_error(combo, e) from None
        params = {**defaults, **combo}
        rows.append(
            {
                "params": {k: params[k] for k in sorted(params)},
                "train": train["metrics"],
                "test": test["metrics"],
            }
        )
        results.append((train, test))

    best = best_index([row["train"]["sharpe"] for row in rows])
    train, test = results[best]
    return clean(
        {
            "rows": rows,
            "best": best,
            "sensitivity": {
                "test_sharpe_same_sign_fraction": same_sign_fraction(
                    [row["test"]["sharpe"] for row in rows], best
                )
            },
            "warnings": merge_warnings(
                train["warnings"], test["warnings"], test["metrics"]["trades"]
            ),
        }
    )


# ---- signals_eval ----


def signals_request(params: Any) -> tuple[Any, Any, Any, Any]:
    """(asset, signal, params, as_of) from signals_eval's JSON-RPC params; raises RuleError."""
    p = bt._fields(params, "params", ("asset", "signal", "as_of"), ("params",))
    return p["asset"], p["signal"], p.get("params"), p["as_of"]


def signals_eval(
    conn: sqlite3.Connection, asset: Any, signal: Any, params: Any, as_of: Any
) -> dict:
    """The signal on the last trading day d with asof(d) <= as_of, and on the trading day before it.

    Trading days are the asset's close obs_dates visible at as_of (pit.trading_days). The evaluator is
    point in time per day, so evaluating just these two days gives the values a full backtest would.
    """
    as_of = bt.check_as_of(as_of)
    asset = bt.check_asset(asset)
    node = bt.check_signal(signal, {} if params is None else params)
    ctx = bt.build_context(conn, asset, node, as_of, execution=False)
    days = pit.trading_days(ctx.kind, asset, "", as_of[:10], ctx.by_id[ctx.close_id])
    days = [d for d in days if pit.asof(d, ctx.kind) <= as_of][-2:]
    if not days:
        raise RuleError("no trading day on or before as_of")
    ev = bt.evaluate_signal(ctx, node, days)
    previous = None
    if len(days) == 2:
        previous = {"date": days[0].isoformat(), "value": ev.signal[0]}
    return clean(
        {
            "date": days[-1].isoformat(),
            "value": ev.signal[-1],
            "previous": previous,
            "parts": {k: v[-1] for k, v in ev.values.items()},
        }
    )
