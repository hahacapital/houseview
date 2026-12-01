import json
import sqlite3
from datetime import date, datetime

import pytest

from houseview_dataengine import db, pit
from houseview_dataengine.expr import Source

DAYS = [
    "2026-01-05",
    "2026-01-06",
    "2026-01-07",
    "2026-01-08",
    "2026-01-09",
    "2026-01-12",
    "2026-01-13",
]  # day 6 (index 5) is the 1-for-4 ex-date


def make_db() -> sqlite3.Connection:
    con = sqlite3.connect(":memory:")
    con.executescript(db.sql("schema_series.sql"))
    obs = []

    def add(sid, d, avail, value, vintage="", fetched="2026-02-01T00:00:00Z"):
        obs.append((sid, d, avail, value, vintage, fetched))

    # equity ABC: raw closes 100.. ; the ex-date close/open are already post-split
    raw = [100.0, 102.0, 104.0, 106.0, 108.0, 27.5, 28.0]
    for d, v in zip(DAYS, raw, strict=True):
        add("yahoo:ABC:close_raw", d, f"{d}T21:00:00Z", v)
        add("yahoo:ABC:open_raw", d, f"{d}T14:30:00Z", v - 1)
    add("yahoo:ABC:split", "2026-01-12", "2026-01-12T14:30:00Z", 4.0)
    con.execute(
        "INSERT INTO series VALUES ('yahoo:ABC:close_raw','ABC','yahoo','USD','daily',NULL,'','')"
    )
    # crypto XYZ
    for i, d in enumerate(DAYS):
        nxt = date.fromisoformat(d).toordinal() + 1
        add("coinbase:XYZ-USD:close", d, f"{date.fromordinal(nxt).isoformat()}T00:00:00Z", 10.0 + i)
        add("coinbase:XYZ-USD:open", d, f"{d}T00:00:00Z", 9.0 + i)
    # revised monthly series, two vintages for 2026-01-01
    add("macro:M", "2025-12-01", "2026-01-10T00:00:00Z", 1.0, "v1", "2026-01-10T00:00:00Z")
    add("macro:M", "2026-01-01", "2026-02-10T00:00:00Z", 2.0, "v1", "2026-02-10T00:00:00Z")
    add("macro:M", "2026-01-01", "2026-03-10T00:00:00Z", 2.5, "v2", "2026-03-10T00:00:00Z")
    con.executemany("INSERT INTO observations VALUES (?,?,?,?,?,?)", obs)
    return con


def rows_for(con, ids):
    return con.execute(
        db.sql("pit_rows.sql"), {"ids": json.dumps(ids), "as_of": "9999-12-31T00:00:00Z"}
    ).fetchall()


@pytest.fixture
def con():
    return make_db()


def abc(con, fn="close"):
    ids = pit.source_ids(fn, "ABC", "equity")
    return pit.PitSource(Source(fn, "ABC"), rows_for(con, ids))


def test_asset_kind(con):
    assert pit.asset_kind("ABC", con) == "equity"
    assert pit.asset_kind("XYZ", con) == "crypto"
    with pytest.raises(pit.UnknownSource):
        pit.asset_kind("NOPE", con)


def test_asset_kind_series_table_only():
    c = sqlite3.connect(":memory:")
    c.executescript(db.sql("schema_series.sql"))
    c.execute(
        "INSERT INTO series VALUES ('coinbase:ETH-USD:close','x','coinbase','USD','daily',NULL,'','')"
    )
    assert pit.asset_kind("ETH", c) == "crypto"


def test_source_ids():
    assert pit.source_ids("close", "ABC", "equity") == ["yahoo:ABC:close_raw", "yahoo:ABC:split"]
    assert pit.source_ids("open", "ABC", "equity") == ["yahoo:ABC:open_raw", "yahoo:ABC:split"]
    assert pit.source_ids("close", "BTC", "crypto") == ["coinbase:BTC-USD:close"]
    assert pit.source_ids("open", "BTC", "crypto") == ["coinbase:BTC-USD:open"]
    assert pit.source_ids("series", "fred:CPI", "equity") == ["fred:CPI"]


def test_asof_equity_dst():
    assert pit.asof("2026-03-06", "equity") == "2026-03-06T21:00:00Z"  # EST
    assert pit.asof("2026-03-09", "equity") == "2026-03-09T20:00:00Z"  # EDT
    assert pit.asof(date(2026, 3, 9), "equity") == "2026-03-09T20:00:00Z"


@pytest.mark.parametrize(
    "d,z", [("2026-03-08", "20:00"), ("2026-10-30", "20:00"), ("2026-11-02", "21:00")]
)
def test_asof_dst_edges(d, z):
    assert pit.asof(d, "equity") == f"{d}T{z}:00Z"


def test_asof_crypto_next_day():
    assert pit.asof("2026-01-31", "crypto") == "2026-02-01T00:00:00Z"


def test_trading_days(con):
    rows = rows_for(con, ["yahoo:ABC:close_raw"])
    got = pit.trading_days("equity", "ABC", "2026-01-06", "2026-01-12", rows)
    assert got == [date(2026, 1, d) for d in (6, 7, 8, 9, 12)]


def test_split_not_applied_before_ex_date(con):
    s = abc(con)
    v = s.observations_at(pit.asof(DAYS[4], "equity"))
    assert v.dtype == "float64"
    assert list(v.index) == DAYS[:5]
    assert list(v.values) == [100.0, 102.0, 104.0, 106.0, 108.0]


def test_split_applied_from_ex_date(con):
    s = abc(con)
    v = s.observations_at(pit.asof(DAYS[5], "equity"))
    assert list(v.values) == [25.0, 25.5, 26.0, 26.5, 27.0, 27.5]


def test_split_visible_at_open_not_before(con):
    s = abc(con, "open")
    before = s.observations_at("2026-01-12T14:29:59Z")
    assert before["2026-01-09"] == 107.0
    at = s.observations_at("2026-01-12T14:30:00Z")
    assert at["2026-01-09"] == 107.0 / 4
    assert at["2026-01-12"] == 26.5  # open of ex-date: post-split, not adjusted


def test_change_points_include_splits(con):
    s = abc(con)
    cps = s.change_points
    assert cps == sorted(set(cps))
    assert "2026-01-12T14:30:00Z" in cps and "2026-01-05T21:00:00Z" in cps


def test_empty_view(con):
    v = abc(con).observations_at("2000-01-01T00:00:00Z")
    assert len(v) == 0 and v.dtype == "float64"


def test_crypto_no_adjust_and_visibility(con):
    s = pit.PitSource(
        Source("close", "XYZ"), rows_for(con, pit.source_ids("close", "XYZ", "crypto"))
    )
    v = s.observations_at(pit.asof(DAYS[1], "crypto"))
    assert list(v.index) == DAYS[:2] and list(v.values) == [10.0, 11.0]
    # day 2's close is not visible at day 1's asof
    assert list(s.observations_at(pit.asof(DAYS[0], "crypto")).index) == DAYS[:1]


def test_revisions(con):
    s = pit.PitSource(Source("series", "macro:M"), rows_for(con, ["macro:M"]))
    assert s.revised is True
    old = s.observations_at("2026-02-15T00:00:00Z")
    new = s.observations_at("2026-03-15T00:00:00Z")
    assert list(old.values) == [1.0, 2.0] and list(new.values) == [1.0, 2.5]
    assert s.change_points[-1] == "2026-03-10T00:00:00Z"
    assert abc(con).revised is False


def test_split_factor_between(con):
    s = abc(con)
    assert s.split_factor_between("2026-01-09", "2026-01-12") == 4.0
    assert s.split_factor_between("2026-01-12", "2026-01-13") == 1.0  # ex-date itself excluded
    assert s.split_factor_between("2026-01-05", "2026-01-09") == 1.0
    assert (
        pit.split_factor_between(
            [("2026-01-12", 4.0), ("2026-01-20", 2.0)], "2026-01-09", "2026-01-20"
        )
        == 8.0
    )


def test_compounding_splits():
    rows = [
        ("yahoo:Q:close_raw", "2026-01-05", 80.0, "2026-01-05T21:00:00Z", "", "f"),
        ("yahoo:Q:split", "2026-01-06", 2.0, "2026-01-06T14:30:00Z", "", "f"),
        ("yahoo:Q:split", "2026-01-08", 5.0, "2026-01-08T14:30:00Z", "", "f"),
    ]
    s = pit.PitSource(Source("close", "Q"), rows)
    assert s.observations_at("2026-01-07T21:00:00Z")["2026-01-05"] == 40.0
    assert s.observations_at("2026-01-08T21:00:00Z")["2026-01-05"] == 8.0


def test_split_requires_ex_date_reached():
    rows = [
        ("yahoo:Q:close_raw", "2026-01-05", 80.0, "2026-01-05T21:00:00Z", "", "f"),
        ("yahoo:Q:split", "2026-01-08", 2.0, "2026-01-06T10:00:00Z", "", "f"),  # available early
    ]
    s = pit.PitSource(Source("close", "Q"), rows)
    assert s.observations_at("2026-01-07T12:00:00Z")["2026-01-05"] == 80.0
    assert s.observations_at("2026-01-08T14:30:00Z")["2026-01-05"] == 40.0


@pytest.mark.parametrize("bad", [0.0, -2.0, float("inf"), None])
def test_bad_split_ratio_ignored(bad):
    rows = [
        ("yahoo:Q:close_raw", "2026-01-05", 80.0, "2026-01-05T21:00:00Z", "", "f"),
        ("yahoo:Q:split", "2026-01-06", bad, "2026-01-06T14:30:00Z", "", "f"),
    ]
    s = pit.PitSource(Source("close", "Q"), rows)
    assert list(s.observations_at("2026-01-07T00:00:00Z").values) == [80.0]
    assert s.split_factor_between("2026-01-01", "2026-01-31") == 1.0
    b, _ = s.backadjusted()
    assert list(b.values) == [80.0] and s.scale_at("2026-01-01T00:00:00Z") == 1.0


@pytest.mark.parametrize("fn", ["close", "open"])
def test_backadjusted_matches_observations_at(fn):
    import random

    rng = random.Random(7)
    days = [f"2026-02-{d:02d}" for d in range(2, 28)]
    rows = []
    for d in days:
        v = rng.uniform(10, 100)
        rows.append(
            (f"yahoo:Q:{fn}_raw", d, v, f"{d}T{'21:00' if fn == 'close' else '14:30'}:00Z", "", "f")
        )
    rows.append(("yahoo:Q:split", "2026-02-10", 4.0, "2026-02-10T14:30:00Z", "", "f"))
    rows.append(("yahoo:Q:split", "2026-02-20", 2.5, "2026-02-20T14:30:00Z", "", "f"))
    s = pit.PitSource(Source(fn, "Q"), rows)
    b, a = s.backadjusted()
    for _ in range(300):
        day = rng.randrange(1, 29)
        inst = f"2026-02-{day:02d}T{rng.randrange(24):02d}:{rng.randrange(60):02d}:00Z"
        if rng.random() < 0.3:
            inst = f"2026-02-{rng.choice([10, 20]):02d}T14:{rng.choice([29, 30, 31])}:00Z"
        got = s.observations_at(inst)
        exp = b[a <= inst] * s.scale_at(inst)
        assert list(got.index) == list(exp.index)
        assert got.to_numpy() == pytest.approx(exp.to_numpy(), rel=1e-12)


def test_backadjusted_rejects_revised_and_scale_nonprice(con):
    s = pit.PitSource(Source("series", "macro:M"), rows_for(con, ["macro:M"]))
    with pytest.raises(ValueError):
        s.backadjusted()
    assert s.scale_at("2026-02-01T00:00:00Z") == 1.0


def _fp(open_avail, split_avail, ex="2026-07-10"):
    rows = [
        ("yahoo:Q:open_raw", "2026-07-09", 80.0, "2026-07-09T13:30:00Z", "", "f"),
        ("yahoo:Q:open_raw", ex, 21.0, open_avail, "", "f"),
        ("yahoo:Q:split", ex, 4.0, split_avail, "", "f"),
    ]
    return pit.PitSource(Source("open", "Q"), rows)


@pytest.mark.parametrize(
    "open_avail,split_avail",
    [
        ("2026-07-10T14:30:00Z", "2026-07-10T15:00:00Z"),
        ("2026-07-10T13:30:00Z", "2026-07-11T13:30:00Z"),
    ],
)
def test_fast_path_refused(open_avail, split_avail):
    s = _fp(open_avail, split_avail)
    assert s.fast_path_ok() is False
    with pytest.raises(ValueError):
        s.backadjusted()


@pytest.mark.parametrize(
    "d,open_z,close_z", [("2026-07-10", "13:30", "20:00"), ("2026-01-12", "14:30", "21:00")]
)
def test_fast_path_normal_yahoo_layout(d, open_z, close_z):
    prev = "2026-07-09" if d.startswith("2026-07") else "2026-01-09"
    for fn, av in (("open", open_z), ("close", close_z)):
        rows = [
            (f"yahoo:Q:{fn}_raw", prev, 80.0, f"{prev}T{close_z}:00Z", "", "f"),
            (f"yahoo:Q:{fn}_raw", d, 21.0, f"{d}T{av}:00Z", "", "f"),
            ("yahoo:Q:split", d, 4.0, f"{d}T{open_z}:00Z", "", "f"),
        ]
        s = pit.PitSource(Source(fn, "Q"), rows)
        assert s.fast_path_ok() is True
        b, a = s.backadjusted()
        h, m = map(int, open_z.split(":"))
        insts = [
            f"{d}T{h:02d}:{m - 1:02d}:59Z",
            f"{d}T{open_z}:00Z",
            f"{d}T{h:02d}:{m:02d}:01Z",
            f"{d}T{close_z}:00Z",
        ]
        for i in insts:
            got = s.observations_at(i)
            exp = b[a <= i] * s.scale_at(i)
            assert list(got.index) == list(exp.index)
            assert got.to_numpy() == pytest.approx(exp.to_numpy(), rel=1e-12)
        assert s.observations_at(insts[0])[prev] == 80.0
        assert s.observations_at(insts[1])[prev] == 20.0


def test_fast_path_refused_invalid_later_vintage():
    rows = [
        ("yahoo:Q:open_raw", "2026-07-09", 80.0, "2026-07-09T13:30:00Z", "", "f"),
        ("yahoo:Q:split", "2026-07-10", 4.0, "2026-07-10T13:30:00Z", "v1", "f1"),
        ("yahoo:Q:split", "2026-07-10", None, "2026-07-11T13:30:00Z", "v2", "f2"),
    ]
    assert pit.PitSource(Source("open", "Q"), rows).fast_path_ok() is False


def test_fast_path_refused_obs_visible_before_ex_date():
    rows = [
        ("yahoo:Q:open_raw", "2026-07-10", 21.0, "2026-07-05T13:30:00Z", "", "f"),
        ("yahoo:Q:split", "2026-07-10", 4.0, "2026-07-01T13:30:00Z", "", "f"),
    ]
    assert pit.PitSource(Source("open", "Q"), rows).fast_path_ok() is False


def test_fast_path_randomized_identity():
    import random
    from datetime import timedelta

    rng = random.Random(2026)
    base = date(2026, 3, 2)
    n_ok = 0
    for _ in range(200):
        fn = rng.choice(["close", "open"])
        days = [(base + timedelta(days=i)).isoformat() for i in range(10)]
        stamp = "21:00:00" if fn == "close" else "14:30:00"
        rows = []
        for d in days:
            if rng.random() < 0.1:
                continue
            av = datetime.fromisoformat(f"{d}T{stamp}") + timedelta(
                hours=rng.choice([0, 0, 0, -20, -3, 1, 30])
            )
            v = None if rng.random() < 0.05 else rng.uniform(10, 100)
            rows.append((f"yahoo:Q:{fn}_raw", d, v, av.strftime("%Y-%m-%dT%H:%M:%SZ"), "", "f"))
        for ex in rng.sample(days[1:], rng.randrange(3)):
            for vi in range(rng.choice([1, 1, 1, 2])):
                av = datetime.fromisoformat(f"{ex}T14:30:00") + timedelta(
                    hours=rng.choice([0, 0, 0, -30, -1, 1, 24]) + vi * 24
                )
                r = rng.choice([4.0, 2.0, 0.5, 0.0, -1.0, None, float("inf")])
                rows.append(
                    ("yahoo:Q:split", ex, r, av.strftime("%Y-%m-%dT%H:%M:%SZ"), f"v{vi}", f"f{vi}")
                )
        s = pit.PitSource(Source(fn, "Q"), rows)
        if not s.fast_path_ok():
            continue
        n_ok += 1
        b, a = s.backadjusted()
        for _ in range(20):
            d = rng.choice(days)
            i = f"{d}T{rng.randrange(24):02d}:{rng.choice([0, 29, 30, 31, 59]):02d}:00Z"
            got = s.observations_at(i)
            exp = b[a <= i] * s.scale_at(i)
            assert list(got.index) == list(exp.index), (rows, i)
            assert got.to_numpy() == pytest.approx(exp.to_numpy(), rel=1e-12, nan_ok=True), (
                rows,
                i,
            )
    assert n_ok > 30
