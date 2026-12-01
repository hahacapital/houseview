import json
import sqlite3
from pathlib import Path

import pytest
from conftest import load_cases

from houseview_dataengine import db, pit

SERIES_CASES = load_cases("as_of.json")
NEWS_CASES = load_cases("news_as_of.json")
CAL_CASES = load_cases("calendar_as_of.json")


def series_db(rows: list[dict]) -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    con.executescript(Path(db.sql_path("schema_series.sql")).read_text(encoding="utf8"))
    con.executemany(
        "INSERT OR IGNORE INTO observations "
        "(series_id, obs_date, available_at, value, vintage, fetched_at) "
        "VALUES (:seriesId, :obsDate, :availableAt, :value, :vintage, :fetchedAt)",
        rows,
    )
    return con


def events_db() -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    con.executescript(db.sql("schema_events.sql"))
    return con


def test_enough_cases():
    assert len(SERIES_CASES) >= 5 and len(NEWS_CASES) >= 3 and len(CAL_CASES) >= 3


def points(rows) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    for sid, obs, val, avail, vint in rows:
        out.setdefault(sid, []).append(
            {"obsDate": obs, "value": val, "availableAt": avail, "vintage": vint}
        )
    return out


@pytest.mark.parametrize("case", SERIES_CASES, ids=lambda c: c["name"])
def test_as_of_sql(case):
    con = series_db(case["rows"])
    q = case["query"]
    rows = con.execute(
        db.sql("as_of.sql"),
        {
            "ids": json.dumps(q["ids"]),
            "as_of": q["asOf"],
            "start": q.get("start"),
            "end": q.get("end"),
        },
    ).fetchall()
    got = {i: [] for i in q["ids"]} | points(rows)
    assert got == case["expect"]


@pytest.mark.parametrize("case", SERIES_CASES, ids=lambda c: c["name"])
def test_view_at_matches_as_of_sql(case):
    con = series_db(case["rows"])
    q = case["query"]
    rows = con.execute(
        db.sql("pit_rows.sql"), {"ids": json.dumps(q["ids"]), "as_of": q["asOf"]}
    ).fetchall()
    view = pit.view_at(rows, q["asOf"])
    for sid in q["ids"]:
        want = [
            (p["obsDate"], p["value"])
            for p in case["expect"].get(sid, [])
            if (q.get("start") is None or p["obsDate"] >= q["start"])
            and (q.get("end") is None or p["obsDate"] <= q["end"])
        ]
        got = [
            (d, v)
            for d, v in view.get(sid, [])
            if (q.get("start") is None or d >= q["start"])
            and (q.get("end") is None or d <= q["end"])
        ]
        assert got == want


def test_view_at_over_all_vintages_at_each_instant():
    rows = [
        ("g", "2024-01-01", 1.0, "2024-01-10T00:00:00Z", "adv", "2024-01-10T00:00:00Z"),
        ("g", "2024-01-01", 2.0, "2024-02-10T00:00:00Z", "rev", "2024-02-10T00:00:00Z"),
    ]
    assert pit.view_at(rows, "2024-01-31T00:00:00Z") == {"g": [("2024-01-01", 1.0)]}
    assert pit.view_at(rows, "2024-03-01T00:00:00Z") == {"g": [("2024-01-01", 2.0)]}
    assert pit.view_at(rows, "2024-01-01T00:00:00Z") == {}


def test_pit_rows_sql_returns_all_vintages_ordered():
    con = series_db(
        [
            {
                "seriesId": "b",
                "obsDate": "2024-01-01",
                "availableAt": "2024-01-02T00:00:00Z",
                "value": 1.0,
                "vintage": "x",
                "fetchedAt": "2024-01-02T00:00:00Z",
            },
            {
                "seriesId": "a",
                "obsDate": "2024-01-01",
                "availableAt": "2024-01-05T00:00:00Z",
                "value": 2.0,
                "vintage": "y",
                "fetchedAt": "2024-01-05T00:00:00Z",
            },
            {
                "seriesId": "a",
                "obsDate": "2024-01-01",
                "availableAt": "2024-01-03T00:00:00Z",
                "value": 3.0,
                "vintage": "x",
                "fetchedAt": "2024-01-03T00:00:00Z",
            },
        ]
    )
    rows = con.execute(
        db.sql("pit_rows.sql"), {"ids": '["a","b"]', "as_of": "2025-01-01T00:00:00Z"}
    ).fetchall()
    assert [(r[0], r[3]) for r in rows] == [
        ("a", "2024-01-03T00:00:00Z"),
        ("a", "2024-01-05T00:00:00Z"),
        ("b", "2024-01-02T00:00:00Z"),
    ]


@pytest.mark.parametrize("case", NEWS_CASES, ids=lambda c: c["name"])
def test_news_sql(case):
    con = events_db()
    for n in case["rows"]:
        con.execute(
            "INSERT OR IGNORE INTO news (id, source, title, summary, url, published_at, "
            "available_at, fetched_at) VALUES (:id, :source, :title, :summary, :url, "
            ":publishedAt, :availableAt, :fetchedAt)",
            n,
        )
        for s in n["symbols"]:
            con.execute(
                "INSERT OR IGNORE INTO news_symbols (news_id, symbol) VALUES (?, ?)", (n["id"], s)
            )
    q = case["query"]
    rows = con.execute(
        db.sql("news_as_of.sql"),
        {
            "symbols": json.dumps(q["symbols"]) if q["symbols"] is not None else None,
            "since": q["since"],
            "until": q.get("until"),
            "as_of": q["asOf"],
            "limit": q["limit"],
        },
    ).fetchall()
    assert [r[0] for r in rows] == case["expect"]


@pytest.mark.parametrize("case", CAL_CASES, ids=lambda c: c["name"])
def test_calendar_sql(case):
    con = events_db()
    con.executemany(
        "INSERT OR IGNORE INTO calendar (id, source, symbol, kind, event_date, time_of_day, "
        "fiscal_period, eps_forecast, available_at, fetched_at) VALUES (:id, :source, :symbol, "
        ":kind, :eventDate, :timeOfDay, :fiscalPeriod, :epsForecast, :availableAt, :fetchedAt)",
        [{**e, "fiscalPeriod": e["fiscalPeriod"] or ""} for e in case["rows"]],
    )
    q = case["query"]
    rows = con.execute(
        db.sql("calendar_as_of.sql"),
        {
            "symbols": json.dumps(q["symbols"]) if q["symbols"] is not None else None,
            "start": q["start"],
            "end": q["end"],
            "as_of": q["asOf"],
        },
    ).fetchall()
    assert [r[0] for r in rows] == case["expect"]


def test_open_ro_is_read_only(tmp_path):
    p = tmp_path / "x.db"
    w = sqlite3.connect(p)
    w.executescript(db.sql("schema_series.sql"))
    w.close()
    con = db.open_ro(str(p))
    with pytest.raises(sqlite3.OperationalError):
        con.execute(
            "INSERT INTO series (id, name, source, unit, freq) VALUES ('a','a','a','a','D')"
        )
    with pytest.raises(db.DatabaseNotFound):
        db.open_ro(str(tmp_path / "nope.db"))
