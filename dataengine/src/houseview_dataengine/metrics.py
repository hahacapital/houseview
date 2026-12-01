"""Performance metrics over a closing-equity curve. Undefined values are NaN (serialised as null).

Sums use math.fsum (exactly rounded), so results do not depend on summation order or platform.
"""

import math
from collections.abc import Sequence
from datetime import date

NAN = float("nan")
ANNUALISATION = {"equity": 252, "crypto": 365}


def total_return(equity: Sequence[float]) -> float:
    """E_end / E_start - 1."""
    if not equity:
        return NAN
    return equity[-1] / equity[0] - 1


def cagr(dates: Sequence[date], equity: Sequence[float]) -> float:
    """(E_end / E_start) ** (365.25 / calendar days between the first and last date) - 1."""
    if len(equity) < 2:
        return NAN
    days = (dates[-1] - dates[0]).days
    if days <= 0:
        return NAN
    ratio = equity[-1] / equity[0]
    if not ratio >= 0:
        return NAN
    return ratio ** (365.25 / days) - 1


def max_drawdown(equity: Sequence[float]) -> float:
    """min over t of E_t / max(E_0..E_t) - 1 (0.0 when equity never falls, NaN when empty)."""
    if not equity:
        return NAN
    peak = equity[0]
    worst = 0.0
    for v in equity:
        peak = max(peak, v)
        dd = v / peak - 1
        if dd < worst or math.isnan(dd):
            worst = dd
    return worst


def daily_returns(equity: Sequence[float]) -> list[float]:
    return [equity[i] / equity[i - 1] - 1 for i in range(1, len(equity))]


def sharpe(equity: Sequence[float], kind: str) -> float:
    """mean(daily returns) / std(daily returns, ddof=1) * sqrt(A); A = 252 equity, 365 crypto."""
    r = daily_returns(equity)
    n = len(r)
    if n < 2:
        return NAN
    mean = math.fsum(r) / n
    var = math.fsum((x - mean) ** 2 for x in r) / (n - 1)
    if not var > 0:
        return NAN
    return mean / math.sqrt(var) * math.sqrt(ANNUALISATION[kind])


def win_rate(closed_pnls: Sequence[float]) -> float:
    """Closed trades with pnl > 0 (after costs) / closed trades."""
    if not closed_pnls:
        return NAN
    return sum(1 for p in closed_pnls if p > 0) / len(closed_pnls)


def exposure(held: Sequence[bool]) -> float:
    """Days with shares > 0 at the close / trading days."""
    if not held:
        return NAN
    return sum(1 for h in held if h) / len(held)


def summary(
    dates: Sequence[date],
    equity: Sequence[float],
    held: Sequence[bool],
    closed_pnls: Sequence[float],
    kind: str,
) -> dict:
    return {
        "total_return": total_return(equity),
        "cagr": cagr(dates, equity),
        "max_drawdown": max_drawdown(equity),
        "sharpe": sharpe(equity, kind),
        "win_rate": win_rate(closed_pnls),
        "trades": len(closed_pnls),
        "exposure": exposure(held),
    }
