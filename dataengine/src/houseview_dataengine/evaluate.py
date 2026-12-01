"""Point-in-time evaluation of a signal expression over a grid of signal days.

For each day d only rows with available_at <= asof(d, kind) are used (see pit.PitSource).

"Leaves" are every Source and Window node of the expression, including the inner nodes of nested windows.
Each leaf's value on d is the value, at the last observation, of the window computed over the
observations visible at asof(d). Leaves are computed per underlying PitSource, and both paths give
bit-identical results:

- Fast path (PitSource.fast_path_ok()): PitSource.epoch_views() splits time into at most S+1 split
  epochs. Each epoch has one array whose values are exactly what observations_at() returns for that epoch
  (raw divided by the known split ratios, in the same order). The leaves are computed once per epoch on
  that array. The value on d is the leaf's value at the last observation visible at asof(d), which equals
  recomputing on observations_at(asof(d)) whenever the visible observations are a prefix of the
  obs_date order (every window is causal and is computed element by element in a fixed order). Days on
  which they are not (an observation arrived after a later-dated one) fall back to the slow path.
- Slow path (revised series, odd split timing, or force_slow): every leaf is recomputed on
  observations_at(asof(d)) only when asof(d) crosses a new PitSource.change_points entry, and the last
  value is reused until the next one. Cost: one full recompute, O(observations x window), per change
  point crossed.

Observations whose value is NULL or non-finite are not observations: windows skip them and a source
carries its last visible value forward (a missing price on a trading day keeps the previous close).

Arithmetic, comparisons and logic are vectorised over the day grid:
- missing values are NaN; arithmetic propagates NaN; any non-finite result (x/0, overflow) is NaN;
- a comparison with a NaN side is False; and/or/not work on the comparisons' booleans;
- on any day where some leaf is NaN, the signal is False regardless of the logic, so e.g.
  `not (close < sma(close, 120))` is False before warmup_end. Only leaves mask a day: a NaN produced by
  arithmetic (x / 0) only makes its own comparison False.

EvalResult.values has, for each comparison of the top-level boolean tree (reached through and/or/not,
numbered from 0 in left-to-right source order), the keys "<i>.lhs" and "<i>.rhs" with the per-day
operand values; NaN is reported as None. EvalResult.warmup_end is the first day on which every leaf has
a finite value, or None if that never happens; with no sources it is the first day.
"""

import math
import operator
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import date

import numpy as np
import pandas as pd

from .expr import CMP_OPS, Binary, ExprError, Node, Num, Source, Unary, Window, is_boolean
from .pit import PitSource, asof

Leaf = Source | Window

_ARITH: dict[str, Callable[[np.ndarray, np.ndarray], np.ndarray]] = {
    "+": operator.add,
    "-": operator.sub,
    "*": operator.mul,
    "/": operator.truediv,
}
_CMP: dict[str, Callable[[np.ndarray, np.ndarray], np.ndarray]] = {
    ">": operator.gt,
    ">=": operator.ge,
    "<": operator.lt,
    "<=": operator.le,
    "==": operator.eq,
    "!=": operator.ne,
}


@dataclass(frozen=True)
class EvalResult:
    signal: list[bool]
    values: dict[str, list[float | None]]
    warmup_end: date | None


def _ts(stamps: Sequence[str]) -> np.ndarray:
    """'YYYY-MM-DDTHH:MM:SSZ' strings -> datetime64[s] (order-preserving)."""
    return np.array([s.removesuffix("Z") for s in stamps], dtype="datetime64[s]")


def _finite_or_nan(x: np.ndarray) -> np.ndarray:
    x = np.array(x, dtype="float64")  # copy: pandas may hand back read-only views
    x[~np.isfinite(x)] = np.nan
    return x


def _window(fn: str, x: np.ndarray, n: int) -> np.ndarray:
    """Window function over an observation array; NaN until n observations are available.

    Element k depends only on x[:k+1] and is computed by the same operations whatever len(x) is,
    so a prefix of the observations gives bit-identical values (fast path == slow path).
    """
    m = len(x)
    out = np.full(m, np.nan)
    if fn == "sma":
        if m >= n:
            k = m - n + 1
            acc = x[:k].copy()
            for j in range(1, n):  # fixed left-to-right summation order per window
                acc += x[j : j + k]
            out[n - 1 :] = acc / n
    elif fn == "lag":
        if m > n:
            out[n:] = x[:-n]
    elif fn == "pct_change":
        if m > n:
            with np.errstate(all="ignore"):
                out[n:] = x[n:] / x[:-n] - 1.0
    elif fn == "ema":
        out = pd.Series(x).ewm(span=n, adjust=False, min_periods=n).mean().to_numpy(dtype="float64")
    elif fn == "rank_pct":
        s = pd.Series(x).rolling(n).rank(method="average", pct=True)
        out = s.to_numpy(dtype="float64")
    else:
        raise ValueError(f"unknown window function: {fn}")
    return _finite_or_nan(out)


def _compute(leaves: list[Leaf], x: np.ndarray) -> dict[Leaf, np.ndarray]:
    """All leaves of one source over observation array x; leaves are ordered inner before outer."""
    got: dict[Leaf, np.ndarray] = {}
    for leaf in leaves:
        got[leaf] = x if isinstance(leaf, Source) else _window(leaf.fn, got[leaf.x], leaf.n)
    return got


def _source_values(
    ps: PitSource,
    leaves: list[Leaf],
    inst_s: list[str],
    inst_t: np.ndarray,
    force_slow: bool,
) -> dict[Leaf, np.ndarray]:
    m = len(inst_s)
    out = {leaf: np.full(m, np.nan) for leaf in leaves}
    slow_days = np.ones(m, dtype=bool)
    if not force_slow and ps.fast_path_ok():
        slow_days[:] = False
        avail, epochs = ps.epoch_views()
        at_all = _ts(avail)
        epoch = np.searchsorted(_ts([st for st, _ in epochs[1:]]), inst_t, side="right")
        for e, (_start, values) in enumerate(epochs):
            sel = np.flatnonzero(epoch == e)
            if not len(sel):
                continue
            keep = np.isfinite(values)
            x, at = values[keep], at_all[keep]
            t = inst_t[sel]
            # last visible observation: max{k : A_k <= t}, valid for any availability order
            last = np.searchsorted(np.minimum.accumulate(at[::-1])[::-1], t, side="right") - 1
            prefix = np.searchsorted(np.sort(at), t, side="right") == last + 1
            slow_days[sel[~prefix]] = True  # visible set is not a prefix of the obs_date order
            ok = prefix & (last >= 0)
            got = _compute(leaves, x)
            for leaf in leaves:
                out[leaf][sel[ok]] = got[leaf][last[ok]]
    if slow_days.any():
        # O(observations x window) per change point crossed; fine for revised (e.g. monthly) series.
        idx = np.flatnonzero(slow_days)
        keys = np.searchsorted(_ts(ps.change_points), inst_t[idx], side="right")
        uniq, first, inv = np.unique(keys, return_index=True, return_inverse=True)
        vals = np.full((len(leaves), len(uniq)), np.nan)
        for u in range(len(uniq)):  # one recompute per change point actually crossed
            obs = ps.observations_at(inst_s[idx[first[u]]]).to_numpy(dtype="float64")
            obs = obs[np.isfinite(obs)]
            if len(obs):
                got = _compute(leaves, obs)
                for li, leaf in enumerate(leaves):
                    vals[li, u] = got[leaf][-1]
        for li, leaf in enumerate(leaves):
            out[leaf][idx] = vals[li, inv]
    return out


def evaluate(
    node: Node,
    sources: dict[Source, PitSource],
    days: list[date],
    kind: str,
    *,
    force_slow: bool = False,
) -> EvalResult:
    """Evaluate a boolean signal on each of days using only data visible at asof(d, kind).

    force_slow disables the fast path (for cross-checking in tests).
    """
    try:
        return _evaluate(node, sources, days, kind, force_slow)
    except RecursionError:
        raise ExprError("expression too deep", 0) from None


def _evaluate(
    node: Node, sources: dict[Source, PitSource], days: list[date], kind: str, force_slow: bool
) -> EvalResult:
    if not is_boolean(node):
        raise ExprError("signal must be a comparison or an and/or/not expression", 0)
    m = len(days)
    inst_s = [asof(d, kind) for d in days]
    inst_t = _ts(inst_s)

    # 1. Every Source/Window node, grouped by source, inner before outer (depth = windows around src).
    depth: dict[Leaf, tuple[Source, int]] = {}
    stack: list[Node] = [node]
    while stack:
        n = stack.pop()
        if isinstance(n, Source | Window):
            chain: list[Leaf] = []
            c: Node = n
            while isinstance(c, Window) and c not in depth:
                chain.append(c)
                c = c.x
            if isinstance(c, Source) and c not in depth:
                depth[c] = (c, 0)
            base_src, base_d = depth[c]
            for i, w in enumerate(reversed(chain), start=1):
                depth[w] = (base_src, base_d + i)
        elif isinstance(n, Unary):
            stack.append(n.x)
        elif isinstance(n, Binary):
            stack.append(n.b)
            stack.append(n.a)
    by_src: dict[Source, list[Leaf]] = {}
    for leaf, (src, _d) in sorted(depth.items(), key=lambda kv: kv[1][1]):
        by_src.setdefault(src, []).append(leaf)
    leaf_vals: dict[Leaf, np.ndarray] = {}
    for src in sorted(by_src, key=lambda s: (s.fn, s.arg)):
        if src not in sources:
            raise ValueError(f"no data for {src.fn}({src.arg!r})")
        leaf_vals.update(_source_values(sources[src], by_src[src], inst_s, inst_t, force_slow))

    # 2. Day-grid evaluation, post-order with an explicit stack (one entry per node).
    memo: dict[int, np.ndarray] = {}
    work: list[tuple[Node, bool]] = [(node, False)]
    while work:
        n, ready = work.pop()
        if id(n) in memo:
            continue
        if isinstance(n, Num):
            memo[id(n)] = np.full(m, n.value, dtype="float64")
        elif isinstance(n, Source | Window):
            memo[id(n)] = leaf_vals[n]
        elif not ready:
            work.append((n, True))
            if isinstance(n, Unary):
                work.append((n.x, False))
            elif isinstance(n, Binary):
                work.append((n.b, False))
                work.append((n.a, False))
        elif isinstance(n, Unary):
            x = memo[id(n.x)]
            memo[id(n)] = ~x if n.op == "not" else -x
        elif isinstance(n, Binary):
            a, b = memo[id(n.a)], memo[id(n.b)]
            if n.op == "and":
                memo[id(n)] = a & b
            elif n.op == "or":
                memo[id(n)] = a | b
            elif n.op in CMP_OPS:
                memo[id(n)] = _CMP[n.op](a, b) & np.isfinite(a) & np.isfinite(b)
            else:
                with np.errstate(all="ignore"):
                    memo[id(n)] = _finite_or_nan(_ARITH[n.op](a, b))

    # 3. Operand values of the top-level comparisons, left to right.
    cmps: list[Binary] = []
    stack = [node]
    while stack:
        n = stack.pop()
        if isinstance(n, Binary) and n.op in ("and", "or"):
            stack.append(n.b)
            stack.append(n.a)
        elif isinstance(n, Unary) and n.op == "not":
            stack.append(n.x)
        elif isinstance(n, Binary) and n.op in CMP_OPS:
            cmps.append(n)
    values: dict[str, list[float | None]] = {}
    for i, c in enumerate(cmps):
        values[f"{i}.lhs"] = _to_list(memo[id(c.a)])
        values[f"{i}.rhs"] = _to_list(memo[id(c.b)])

    ready_days = np.ones(m, dtype=bool)
    for v in leaf_vals.values():
        ready_days &= np.isfinite(v)
    hits = np.flatnonzero(ready_days)
    warmup_end = days[int(hits[0])] if len(hits) else None

    # A day on which any leaf (Source or Window node) is NaN never signals, whatever the logic.
    signal = memo[id(node)] & ready_days
    return EvalResult(signal=[bool(x) for x in signal], values=values, warmup_end=warmup_end)


def _to_list(x: np.ndarray) -> list[float | None]:
    return [v if math.isfinite(v) else None for v in x.tolist()]
