"""Point-in-time views over all vintages of a series."""

from collections.abc import Iterable, Sequence
from typing import Any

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
