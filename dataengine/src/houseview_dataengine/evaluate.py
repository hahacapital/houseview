"""Point-in-time evaluation of a signal expression over a grid of signal days.

For each day d only rows with available_at <= asof(d, kind) are used (see pit.PitSource).

Source/Window subtrees ("chains": a Source wrapped in zero or more window functions) are computed per
underlying PitSource:

- Fast path (PitSource.fast_path_ok()): every chain is computed once on the back-adjusted full series
  B. The value on d is the chain's value at the last observation visible at asof(d), times
  scale_at(asof(d)) when the chain is price-scaled. That equals recomputing on observations_at(asof(d))
  whenever the visible observations form a prefix of B in obs_date order (all windows are causal). Days
  on which they do not (an observation arrived after a later-dated one) fall back to the slow path.
- Slow path (revised series, odd split timing, or force_slow): the chain is recomputed on
  observations_at(asof(d)) only when asof(d) crosses a new PitSource.change_points entry, and the last
  value is reused until the next one.

Observations whose value is NULL or non-finite are not observations: windows skip them and a source
carries its last visible value forward (a missing price on a trading day keeps the previous close).

Arithmetic, comparisons and logic are vectorised over the day grid:
- missing values are NaN; arithmetic propagates NaN; any non-finite result (x/0, overflow) is NaN;
- a comparison with a NaN side is False; and/or/not work on the comparisons' booleans;
- on any day where some Source/Window chain is NaN the signal is False regardless of the logic, so
  e.g. `not (close < sma(close, 120))` is False before warmup_end. Only chains mask: a NaN made by
  arithmetic (x / 0) just makes its comparison False.

EvalResult.values has, for each comparison of the top-level boolean tree (reached through and/or/not,
numbered 0.. in left-to-right source order), keys "<i>.lhs" and "<i>.rhs" with the per-day operand
values; NaN is reported as None. EvalResult.warmup_end is the first day on which every chain (so every
source and every window) has a finite value, or None if that never happens; with no sources it is the
first day.
"""

import math
import operator
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import date

import numpy as np
import pandas as pd
from numpy.lib.stride_tricks import sliding_window_view

from .expr import CMP_OPS, Binary, ExprError, Node, Num, Source, Unary, Window, is_boolean
from .pit import PitSource, asof

SCALE_FREE = ("pct_change", "rank_pct")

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

Chain = tuple[Source, list[tuple[str, int]]]  # leaf source, window fns innermost first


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
    """Window function over an observation array; NaN until n observations are available."""
    m = len(x)
    out = np.full(m, np.nan)
    if fn == "sma":
        if m >= n:
            out[n - 1 :] = sliding_window_view(x, n).mean(axis=1)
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


def _apply(fns: list[tuple[str, int]], x: np.ndarray) -> np.ndarray:
    for fn, n in fns:
        x = _window(fn, x, n)
    return x


def _unwrap(node: Source | Window) -> Chain:
    fns: list[tuple[str, int]] = []
    while isinstance(node, Window):
        fns.append((node.fn, node.n))
        node = node.x
    return node, fns[::-1]


def _scaled(chain: Chain) -> bool:
    """Price chains scale with not-yet-known splits unless a scale-free function intervenes."""
    src, fns = chain
    return src.fn in ("close", "open") and not any(fn in SCALE_FREE for fn, _ in fns)


def _source_values(
    ps: PitSource,
    chains: dict[Source | Window, Chain],
    inst_s: list[str],
    inst_t: np.ndarray,
    force_slow: bool,
) -> dict[Source | Window, np.ndarray]:
    m = len(inst_s)
    out = {node: np.full(m, np.nan) for node in chains}
    slow_days = np.ones(m, dtype=bool)
    if not force_slow and ps.fast_path_ok():
        b, a = ps.backadjusted()
        bv = b.to_numpy(dtype="float64")
        keep = np.isfinite(bv)
        bv = bv[keep]
        at = _ts(list(a.to_numpy()[keep]))
        # last visible observation: max{k : A_k <= t}, valid for any availability order
        suffix_min = np.minimum.accumulate(at[::-1])[::-1]
        last = np.searchsorted(suffix_min, inst_t, side="right") - 1
        count = np.searchsorted(np.sort(at), inst_t, side="right")
        slow_days = count != last + 1  # visible set is not a prefix of the obs_date order
        has = (last >= 0) & ~slow_days
        g = None
        if any(_scaled(c) for c in chains.values()):
            g = np.array([ps.scale_at(i) for i in inst_s], dtype="float64")
        for node, chain in chains.items():
            f = _apply(chain[1], bv)
            v = out[node]
            v[has] = f[last[has]]
            if g is not None and _scaled(chain):
                v *= g
    if slow_days.any():
        idx = np.flatnonzero(slow_days)
        keys = np.searchsorted(_ts(ps.change_points), inst_t[idx], side="right")
        uniq, first, inv = np.unique(keys, return_index=True, return_inverse=True)
        vals = np.full((len(chains), len(uniq)), np.nan)
        for u in range(len(uniq)):  # one recompute per change point actually crossed
            obs = ps.observations_at(inst_s[idx[first[u]]]).to_numpy(dtype="float64")
            obs = obs[np.isfinite(obs)]
            if len(obs):
                for ci, chain in enumerate(chains.values()):
                    vals[ci, u] = _apply(chain[1], obs)[-1]
        for ci, node in enumerate(chains):
            out[node][idx] = vals[ci, inv]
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

    # 1. Chains, grouped by their leaf source.
    roots: dict[Source | Window, Chain] = {}
    stack: list[Node] = [node]
    while stack:
        n = stack.pop()
        if isinstance(n, Source | Window):
            if n not in roots:
                roots[n] = _unwrap(n)
        elif isinstance(n, Unary):
            stack.append(n.x)
        elif isinstance(n, Binary):
            stack.append(n.b)
            stack.append(n.a)
    by_src: dict[Source, dict[Source | Window, Chain]] = {}
    for r, chain in roots.items():
        by_src.setdefault(chain[0], {})[r] = chain
    leaf: dict[Source | Window, np.ndarray] = {}
    for src in sorted(by_src, key=lambda s: (s.fn, s.arg)):
        if src not in sources:
            raise ValueError(f"no data for {src.fn}({src.arg!r})")
        leaf.update(_source_values(sources[src], by_src[src], inst_s, inst_t, force_slow))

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
            memo[id(n)] = leaf[n]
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
    for v in leaf.values():
        ready_days &= np.isfinite(v)
    hits = np.flatnonzero(ready_days)
    warmup_end = days[int(hits[0])] if len(hits) else None

    # A day on which any chain (source or window) is NaN never signals, whatever the logic (`not`).
    signal = memo[id(node)] & ready_days
    return EvalResult(signal=[bool(x) for x in signal], values=values, warmup_end=warmup_end)


def _to_list(x: np.ndarray) -> list[float | None]:
    return [v if math.isfinite(v) else None for v in x.tolist()]
