"""Point-in-time views over all vintages of a series."""

import sqlite3
from collections.abc import Iterable, Sequence
from datetime import date, datetime, timedelta
from datetime import time as dtime
from typing import Any, Literal
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from .expr import Source

Row = Sequence[Any]  # series_id, obs_date, value, available_at, vintage, fetched_at


def view_at(rows: Iterable[Row], instant: str) -> dict[str, list[tuple[str, float | None]]]:
    """Per obs_date keep the latest row with available_at <= instant (ties: max fetched_at, then max vintage).

    Mirrors as_of.sql, which orders by available_at DESC, fetched_at DESC, vintage DESC.
    """
    best: dict[tuple[str, str], tuple[str, str, str, float | None]] = {}
    for series_id, obs_date, value, available_at, vintage, fetched_at in rows:
        if available_at > instant:
            continue
        key = (series_id, obs_date)
        cur = best.get(key)
        if cur is None or (available_at, fetched_at, vintage) > cur[:3]:
            best[key] = (available_at, fetched_at, vintage, value)
    out: dict[str, list[tuple[str, float | None]]] = {}
    for (series_id, obs_date), (_a, _f, _v, value) in sorted(best.items()):
        out.setdefault(series_id, []).append((obs_date, value))
    return out


_NY = ZoneInfo("America/New_York")
_UTC = ZoneInfo("UTC")
_FMT = "%Y-%m-%dT%H:%M:%SZ"


class UnknownSource(Exception):
    def __init__(self, id: str):
        super().__init__(f"unknown source: {id}")
        self.id = id


def _exists(con: sqlite3.Connection, series_id: str) -> bool:
    return (
        con.execute(
            "SELECT 1 FROM series WHERE id = ? UNION ALL "
            "SELECT 1 FROM observations WHERE series_id = ? LIMIT 1",
            (series_id, series_id),
        ).fetchone()
        is not None
    )


def asset_kind(sym: str, con: sqlite3.Connection) -> Literal["equity", "crypto"]:
    """'crypto' when coinbase:<SYM>-USD:close exists, else 'equity' for yahoo:<SYM>:close_raw.

    Crypto is preferred when both exist. Raises UnknownSource when neither does.
    """
    if _exists(con, f"coinbase:{sym}-USD:close"):
        return "crypto"
    if _exists(con, f"yahoo:{sym}:close_raw"):
        return "equity"
    raise UnknownSource(sym)


def source_ids(fn: str, arg: str, kind: str) -> list[str]:
    """Series ids feeding a source function; equity prices also need the split series."""
    if fn == "series":
        return [arg]
    if fn not in ("close", "open"):
        raise ValueError(f"unknown source function: {fn}")
    if kind == "crypto":
        return [f"coinbase:{arg}-USD:{fn}"]
    if kind == "equity":
        return [f"yahoo:{arg}:{fn}_raw", f"yahoo:{arg}:split"]
    raise ValueError(f"unknown asset kind: {kind}")


def _as_date(d: str | date) -> date:
    return d if isinstance(d, date) else date.fromisoformat(d)


def trading_days(kind: str, sym: str, start: str, end: str, rows: Iterable[Row]) -> list[date]:
    """Dates in [start, end] on which the asset has a close observation (any vintage).

    A counted date's close value may be NULL; callers (Task 5) carry the last visible value forward.
    """
    close_id = source_ids("close", sym, kind)[0]
    out = {r[1] for r in rows if r[0] == close_id and start <= r[1] <= end}
    return [date.fromisoformat(d) for d in sorted(out)]


def asof(d: str | date, kind: str) -> str:
    """Instant at which signal day d is evaluated: 16:00 New York (equity) or d+1 00:00Z (crypto)."""
    day = _as_date(d)
    if kind == "crypto":
        return (datetime.combine(day + timedelta(days=1), dtime(0, 0), tzinfo=_UTC)).strftime(_FMT)
    if kind == "equity":
        return datetime.combine(day, dtime(16, 0), tzinfo=_NY).astimezone(_UTC).strftime(_FMT)
    raise ValueError(f"unknown asset kind: {kind}")


def split_factor_between(splits: Iterable[tuple[str, float]], t: str, d: str) -> float:
    """Product of ratios of splits with t < ex_date <= d. Holdings shares multiply by this."""
    f = 1.0
    for ex, ratio in splits:
        if t < ex <= d:
            f *= ratio
    return f


class PitSource:
    """All vintages of one source function's rows, viewable as of any instant."""

    def __init__(self, source: Source, rows: Iterable[Row]):
        self.source = source
        rows = list(rows)
        is_price = source.fn in ("close", "open")
        self._split_rows = [r for r in rows if is_price and str(r[0]).endswith(":split")]
        self._rows = [r for r in rows if not (is_price and str(r[0]).endswith(":split"))]
        # Instants at which observations_at() can change: every row's available_at, plus the start of
        # each split ex-date (a split row may be available before its ex-date takes effect).
        self.change_points: list[str] = sorted(
            {r[3] for r in rows} | {f"{r[1]}T00:00:00Z" for r in self._split_rows}
        )
        seen: set[tuple[str, str]] = set()
        revised = False
        for r in self._rows:
            key = (r[0], r[1])
            if key in seen:
                revised = True
                break
            seen.add(key)
        self.revised: bool = revised

    def _all_splits(self) -> list[tuple[str, float]]:
        return self._splits_from(view_at(self._split_rows, "9999-12-31T23:59:59Z"))

    @staticmethod
    def _splits_from(view: dict[str, list[tuple[str, float | None]]]) -> list[tuple[str, float]]:
        # Splits whose ratio is missing, non-finite or <= 0 are ignored (no inf/NaN may leak out).
        return [
            (ex, float(v))
            for pts in view.values()
            for ex, v in pts
            if v is not None and np.isfinite(v) and v > 0
        ]

    def _splits_at(self, instant: str) -> list[tuple[str, float]]:
        """Splits known at instant: available_at <= instant and ex-date <= date(instant)."""
        view = view_at(self._split_rows, instant)
        return [(ex, r) for ex, r in self._splits_from(view) if ex <= instant[:10]]

    def split_factor_between(self, t: str, d: str) -> float:
        return split_factor_between(self._splits_at("9999-12-31T23:59:59Z"), t, d)

    def observations_at(self, instant: str) -> pd.Series:
        """Per obs_date value visible at instant, split-adjusted as known at instant."""
        pts = [p for series in view_at(self._rows, instant).values() for p in series]
        pts.sort(key=lambda p: p[0])
        dates = np.array([p[0] for p in pts], dtype=object)
        values = np.array([np.nan if p[1] is None else p[1] for p in pts], dtype="float64")
        if self.source.fn in ("close", "open") and len(pts):
            for ex, ratio in self._splits_at(instant):
                values[dates < ex] /= ratio
        return pd.Series(values, index=pd.Index(list(dates), dtype=object), dtype="float64")

    def fast_path_ok(self) -> bool:
        """True when backadjusted()/scale_at() reproduce observations_at() exactly.

        Requires: not revised; at most one vintage per split ex-date; and for every valid split, no
        observation dated >= its ex-date becomes available before the split row itself (otherwise
        that observation would be shown unadjusted at an instant where B*G would adjust it).
        """
        if self.revised:
            return False
        if len({r[1] for r in self._split_rows}) != len(self._split_rows):
            return False  # counts invalid vintages too
        return not any(
            o[1] >= sp[1] and (o[3] < sp[3] or o[3][:10] < sp[1])
            for sp in self._valid_split_rows()
            for o in self._rows
        )

    def _valid_split_rows(self) -> list[Row]:
        return [r for r in self._split_rows if r[2] is not None and np.isfinite(r[2]) and r[2] > 0]

    def backadjusted(self) -> tuple[pd.Series, pd.Series]:
        """(B, A) for fast-path sources: B_t = raw_t / prod(ratios of all splits with ex > t),
        A_t = available_at of obs_date t. Then observations_at(i) == B[A <= i] * scale_at(i).
        Raises ValueError unless fast_path_ok(); callers then use observations_at().
        """
        if not self.fast_path_ok():
            raise ValueError("backadjusted() not valid for this source; use observations_at()")
        pts = sorted((r[1], r[3], r[2]) for r in self._rows)
        dates = np.array([p[0] for p in pts], dtype=object)
        values = np.array([np.nan if p[2] is None else p[2] for p in pts], dtype="float64")
        if self.source.fn in ("close", "open") and len(pts):
            for sp in self._valid_split_rows():
                values[dates < sp[1]] /= float(sp[2])
        idx = pd.Index(list(dates), dtype=object)
        return (
            pd.Series(values, index=idx, dtype="float64"),
            pd.Series([p[1] for p in pts], index=idx, dtype=object),
        )

    def epoch_views(self) -> tuple[list[str], list[tuple[str, np.ndarray]]]:
        """Exact fast-path decomposition of observations_at() (requires fast_path_ok()).

        Returns (A, epochs). A[k] is the available_at of the k-th observation in obs_date order;
        epochs is [(start, values)] ordered by start, the first starting at "" (no split known). A split
        becomes known at max(its available_at, <ex-date>T00:00:00Z), so the known split set changes
        at most once per split. For any instant i, with (start, values) the last epoch whose
        start <= i, observations_at(i) is bit-identical to values[A <= i]: values is raw divided by
        each known split ratio in ex-date order, exactly the operations observations_at performs.
        """
        if not self.fast_path_ok():
            raise ValueError("epoch_views() not valid for this source; use observations_at()")
        pts = sorted((r[1], r[3], r[2]) for r in self._rows)
        dates = np.array([p[0] for p in pts], dtype=object)
        raw = np.array([np.nan if p[2] is None else p[2] for p in pts], dtype="float64")
        splits: list[tuple[str, str, float]] = []
        if self.source.fn in ("close", "open"):
            splits = [
                (max(r[3], f"{r[1]}T00:00:00Z"), r[1], float(r[2]))
                for r in self._valid_split_rows()
            ]
        epochs: list[tuple[str, np.ndarray]] = []
        for start in ["", *sorted({s[0] for s in splits})]:
            values = raw.copy()
            if len(pts):
                for ex, ratio in sorted((ex, r) for eff, ex, r in splits if eff <= start):
                    values[dates < ex] /= ratio
            epochs.append((start, values))
        return [p[1] for p in pts], epochs

    def scale_at(self, instant: str) -> float:
        """Product of ratios of splits not yet known at instant (row not available, or ex-date
        after date(instant)). Splits are matched by row identity (obs_date, vintage).
        1.0 for non-price sources. Only meaningful when fast_path_ok()."""
        if self.source.fn not in ("close", "open"):
            return 1.0
        known = {
            (r[1], r[4])
            for r in self._valid_split_rows()
            if r[3] <= instant and r[1] <= instant[:10]
        }
        g = 1.0
        for r in self._valid_split_rows():
            if (r[1], r[4]) not in known:
                g *= float(r[2])
        return g
