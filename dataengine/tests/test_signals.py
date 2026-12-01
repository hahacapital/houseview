"""Current signal evaluation (signals_eval)."""

import json
from datetime import date, timedelta

import pytest
from test_backtest import AS_OF, DAYS, RULE, SIG, make_db

from houseview_dataengine import backtest as bt
from houseview_dataengine import pit, rpc, sweep

SIGNAL = 'series("test:sig") > 0.5'  # true on days 2..5 and 8..10 of the golden fixture


@pytest.fixture
def golden(tmp_path):
    return make_db(str(tmp_path / "g.db"))


def ev(con, as_of, signal=SIGNAL, params=None, asset="TST"):
    return sweep.signals_eval(con, asset, signal, params, as_of)


def test_before_and_after_a_flip(golden):
    # day 5 (01-09) true, day 6 (01-12) false: asof(d) = d 21:00Z (EST)
    before = ev(golden, "2026-01-09T21:00:00Z")
    assert before == {
        "date": "2026-01-09",
        "value": True,
        "previous": {"date": "2026-01-08", "value": True},
        "parts": {"0.lhs": 1.0, "0.rhs": 0.5},
    }
    after = ev(golden, "2026-01-12T21:00:00Z")
    assert after == {
        "date": "2026-01-12",
        "value": False,
        "previous": {"date": "2026-01-09", "value": True},
        "parts": {"0.lhs": 0.0, "0.rhs": 0.5},
    }


def test_date_is_last_day_whose_asof_has_passed(golden):
    # one second before asof(01-12): the 01-12 close is not yet a signal day
    assert ev(golden, "2026-01-12T20:59:59Z")["date"] == "2026-01-09"
    # far after the data: the last trading day
    assert ev(golden, "2026-06-01T00:00:00Z")["date"] == "2026-01-16"


def test_close_visible_before_asof_is_not_yet_a_signal_day(golden):
    # an intraday close row for 01-19 published at 15:00Z: visible at 18:00Z, but asof(01-19) = 21:00Z
    golden.execute(
        "INSERT INTO observations VALUES "
        "('yahoo:TST:close_raw','2026-01-19','2026-01-19T15:00:00Z',113.0,'','x')"
    )
    golden.commit()
    r = ev(golden, "2026-01-19T18:00:00Z")
    assert r["date"] == "2026-01-16"
    assert r["previous"] == {"date": "2026-01-15", "value": True}
    assert ev(golden, "2026-01-19T21:00:00Z")["date"] == "2026-01-19"


def test_first_day_has_no_previous(golden):
    r = ev(golden, "2026-01-02T21:00:00Z")  # the history day before the period
    assert r["date"] == "2026-01-02"
    assert r["previous"] is None
    assert r["value"] is False


def test_parts_null_during_warmup(golden):
    r = ev(golden, "2026-01-05T21:00:00Z", 'close("TST") > sma(close("TST"), 3)')
    assert r["parts"] == {"0.lhs": 100.0, "0.rhs": None}
    assert r["value"] is False


def test_params_substitute(golden):
    a = ev(golden, "2026-01-09T21:00:00Z", 'series("test:sig") > {t}', {"t": 0.5})
    assert a == ev(golden, "2026-01-09T21:00:00Z")


def test_agrees_with_backtest_signal(golden):
    """The signal behind backtest_run's trades equals signals_eval on each day."""
    r = bt.run_backtest(golden, dict(RULE), AS_OF)
    by_day = {d: ev(golden, pit.asof(d, "equity"))["value"] for d in DAYS}
    assert by_day == {d: s > 0.5 for d, s in zip(DAYS, SIG, strict=True)}
    # an entry at day k's open was decided at day k-1's close (signal true), an exit likewise (false)
    for t in r["trades"]:
        assert by_day[DAYS[DAYS.index(t["entry_date"]) - 1]] is True
        if t["exit_date"]:
            assert by_day[DAYS[DAYS.index(t["exit_date"]) - 1]] is False


def test_crypto_date(tmp_path):
    from test_backtest import DAYS as D

    con = make_db(str(tmp_path / "c.db"))
    rows = []
    for i, d in enumerate(D):
        nxt = (date.fromisoformat(d) + timedelta(days=1)).isoformat()
        rows.append(("coinbase:CC-USD:close", d, f"{nxt}T00:00:00Z", 10.0 + i, "", "x"))
    con.executemany("INSERT INTO observations VALUES (?,?,?,?,?,?)", rows)
    con.commit()
    # asof(01-15) for crypto is 01-16T00:00:00Z
    r = sweep.signals_eval(con, "CC", 'close("CC") > 12', None, "2026-01-16T00:00:00Z")
    assert r["date"] == "2026-01-15"
    assert r["previous"] == {"date": "2026-01-14", "value": True}
    r = sweep.signals_eval(con, "CC", 'close("CC") > 12', None, "2026-01-15T23:59:59Z")
    assert r["date"] == "2026-01-14"


# ---- JSON-RPC ----


def handle(path, params):
    line = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "signals_eval", "params": params})
    return json.loads(rpc.Server(path).handle(line.encode()))


def test_rpc_success(tmp_path):
    path = str(tmp_path / "s.db")
    make_db(path).close()
    resp = handle(path, {"asset": "TST", "signal": SIGNAL, "as_of": "2026-01-12T21:00:00Z"})
    assert resp["result"]["date"] == "2026-01-12"
    assert resp["result"]["value"] is False


@pytest.mark.parametrize(
    ("p", "message"),
    [
        (
            {"asset": "TST", "signal": SIGNAL, "as_of": "2026-01-01T00:00:00Z"},
            "no trading day on or before as_of",
        ),
        ({"asset": "TST", "signal": SIGNAL}, "missing field: as_of"),
        ({"asset": "TST", "signal": SIGNAL, "as_of": AS_OF, "x": 1}, "unknown field: x"),
        ({"asset": "NOPE", "signal": SIGNAL, "as_of": AS_OF}, "unknown asset: NOPE"),
        ({"asset": 1, "signal": SIGNAL, "as_of": AS_OF}, "asset must be"),
        ({"asset": "TST", "signal": "close(", "as_of": AS_OF}, "signal error at"),
        ({"asset": "TST", "signal": 'close("TST")', "as_of": AS_OF}, "boolean"),
        (
            {"asset": "TST", "signal": 'series("nope:x") > 1', "as_of": AS_OF},
            "unknown series: nope:x",
        ),
        ({"asset": "TST", "signal": 'close("TST") > {n}', "as_of": AS_OF}, "missing parameter 'n'"),
        ({"asset": "TST", "signal": SIGNAL, "params": {"n": "x"}, "as_of": AS_OF}, "params.n"),
        ({"asset": "TST", "signal": SIGNAL, "as_of": "2026-01-20"}, "as_of must be"),
    ],
)
def test_rpc_invalid(tmp_path, p, message):
    path = str(tmp_path / "s.db")
    make_db(path).close()
    resp = handle(path, p)
    assert resp["error"]["code"] == -32602, resp
    assert message in resp["error"]["message"]
