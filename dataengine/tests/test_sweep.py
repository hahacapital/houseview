"""Parameter sweep with a train/test split (backtest_sweep)."""

import copy
import json
import math
import sqlite3
from datetime import date, timedelta

import pytest

from houseview_dataengine import backtest as bt
from houseview_dataengine import db, pit, rpc, sweep

AS_OF = "2026-06-01T00:00:00Z"


def wave_days(n: int = 80) -> list[str]:
    d, days = date(2026, 1, 5), []
    while len(days) < n:
        if d.weekday() < 5:
            days.append(d.isoformat())
        d += timedelta(days=1)
    return days


DAYS = wave_days()  # 2026-01-05 .. 2026-04-24; day 40 is 2026-02-27 (a Friday)


def make_db(path: str) -> sqlite3.Connection:
    """80 weekdays of TST: two sine waves plus a drift, so sma crossings happen in both periods.

    test:sig is always 1, so the thresholds t = 0.5 and t = 0.7 give identical results (ties).
    """
    con = sqlite3.connect(path)
    con.executescript(db.sql("schema_series.sql"))
    rows = []
    for k, ds in enumerate(DAYS):
        c = 100 + 10 * math.sin(k / 4) + 3 * math.sin(k * 1.7) + 0.1 * k
        o = 100 + 10 * math.sin((k - 0.5) / 4) + 3 * math.sin((k - 0.5) * 1.7) + 0.1 * k
        rows.append(("yahoo:TST:open_raw", ds, f"{ds}T14:30:00Z", o, "", "f"))
        rows.append(("yahoo:TST:close_raw", ds, pit.asof(ds, "equity"), c, "", "f"))
        rows.append(("test:sig", ds, f"{ds}T20:00:00Z", 1.0, "", "f"))
    con.executemany("INSERT INTO observations VALUES (?,?,?,?,?,?)", rows)
    con.commit()
    return con


# n = sma window, t = series threshold. n = 1: close > sma(close, 1) is close > close, never true ->
# no trades, flat equity, NaN sharpe in both periods.
SIGNAL = 'series("test:sig") > {t} and close("TST") > sma(close("TST"), {n})'
SWEEP_RULE = {
    "asset": "TST",
    "signal": SIGNAL,
    "costs": {"fee_bps": 10, "slippage_bps": 10},
    "period": {"start": DAYS[0], "end": DAYS[-1]},
    "params": {"t": 0.5, "n": 2, "unused": 7},
}
GRID = {"t": [0.5, 0.7], "n": [1, 2, 5]}  # keys deliberately not in sorted order
SPLIT = {"train_end": "2026-02-27"}
TRAIN = {"start": DAYS[0], "end": "2026-02-27"}
TEST = {"start": "2026-02-28", "end": DAYS[-1]}  # first calendar day after train_end (a Saturday)


@pytest.fixture
def golden(tmp_path):
    return make_db(str(tmp_path / "w.db"))


def run_sweep(con, rule=SWEEP_RULE, grid=GRID, split=SPLIT, as_of=AS_OF):
    return sweep.run_sweep(
        con, copy.deepcopy(rule), copy.deepcopy(grid), copy.deepcopy(split), as_of
    )


def single(con, params, period):
    rule = {**SWEEP_RULE, "params": params, "period": period}
    return bt.run_backtest(con, rule, AS_OF)


def test_grid_expansion_order(golden):
    r = run_sweep(golden)
    # keys sorted (n before t), values in the given order, last key varies fastest
    assert [row["params"] for row in r["rows"]] == [
        {"n": 1, "t": 0.5, "unused": 7},
        {"n": 1, "t": 0.7, "unused": 7},
        {"n": 2, "t": 0.5, "unused": 7},
        {"n": 2, "t": 0.7, "unused": 7},
        {"n": 5, "t": 0.5, "unused": 7},
        {"n": 5, "t": 0.7, "unused": 7},
    ]
    assert list(r["rows"][0]["params"]) == ["n", "t", "unused"]  # sorted keys


def test_train_and_test_match_separate_backtests(golden):
    r = run_sweep(golden)
    for row in r["rows"]:
        assert row["train"] == single(golden, row["params"], TRAIN)["metrics"]
        assert row["test"] == single(golden, row["params"], TEST)["metrics"]
        assert set(row) == {"params", "train", "test"}


def test_test_period_uses_history_before_it(golden):
    # sma(close, 5) on the first test day (03-02) needs closes from before the test period
    test_bt = single(golden, {"n": 5, "t": 0.5, "unused": 7}, TEST)
    assert test_bt["warmup_end"] == "2026-03-02"
    assert test_bt["equity"][0] == {"date": "2026-03-02", "value": 10000.0}
    assert run_sweep(golden)["rows"][4]["test"] == test_bt["metrics"]


def test_best_by_train_sharpe_with_tie_and_nan(golden):
    r = run_sweep(golden)
    sh = [row["train"]["sharpe"] for row in r["rows"]]
    assert sh[0] is None and sh[1] is None  # n = 1 never trades: NaN sharpe, ranked last
    assert sh[2] == sh[3] and sh[4] == sh[5]  # constructed ties (t = 0.5 vs 0.7)
    assert sh[2] < sh[4] < 0  # both negative: still ranked above the NaN rows
    assert r["best"] == 4  # the earlier of the tied best pair


def test_ranking_rules():
    nan = math.nan
    assert sweep.best_index([1.0, 2.0, 2.0, 0.5]) == 1  # tie -> earliest
    assert sweep.best_index([nan, None, -1.0]) == 2  # NaN / None rank last
    assert sweep.best_index([nan, None]) == 0  # all undefined -> first row
    assert sweep.best_index([-3.0, -1.0, nan]) == 1


def test_same_sign_fraction():
    f = sweep.same_sign_fraction
    assert f([1.0, 2.0, -1.0, None], 0) == pytest.approx(2 / 3)  # null excluded from both
    assert f([-1.0, 2.0, -0.5, 0.0], 0) == pytest.approx(2 / 4)  # 0 is its own class
    assert f([0.0, 0.0, 1.0], 1) == pytest.approx(2 / 3)
    assert f([None, 1.0], 0) is None  # best's test sharpe undefined
    assert f([math.nan, 1.0], 0) is None
    assert f([None, None], 1) is None


def test_sensitivity_in_result(golden):
    r = run_sweep(golden)
    test_sh = [row["test"]["sharpe"] for row in r["rows"]]
    assert test_sh[0] is None and test_sh[1] is None
    assert test_sh[2] < 0 < test_sh[4]  # n = 2 loses in the test period, best (n = 5) wins
    # rows 2..5 have a test sharpe; rows 4 and 5 share best's sign -> 2 / 4
    assert r["sensitivity"] == {"test_sharpe_same_sign_fraction": 0.5}


def test_warnings():
    small = bt.sample_warning
    rev = "序列 a 有修订，已按每天当时能看到的版本计算"
    assert bt.MIN_TRADES == 20 and sweep.MIN_TRADES is bt.MIN_TRADES
    assert bt.is_sample_warning(small(7)) and not bt.is_sample_warning(rev)
    # only the test-period sample-size warning is kept (first, as in backtest_run); the rest unioned
    assert sweep.merge_warnings([small(5), rev], [small(3), rev], 3) == [small(3), rev]
    assert sweep.merge_warnings([small(1), rev], [rev], 25) == [rev]  # test has enough trades
    assert sweep.merge_warnings([small(2)], [small(2)], 2) == [small(2)]
    assert sweep.merge_warnings([], [], 25) == []


def test_warnings_in_result(golden):
    r = run_sweep(golden)
    best = r["rows"][r["best"]]
    assert best["train"]["trades"] == 5 and best["test"]["trades"] == 3
    # the train period's "5 trades" warning is dropped; only the best's test trades are reported
    assert r["warnings"] == ["样本太少：只有 3 笔交易，结论不可靠"]


def test_sources_built_once(golden, monkeypatch):
    built = []
    orig = sweep.bt.build_context

    def spy(*a, **k):
        built.append(1)
        return orig(*a, **k)

    monkeypatch.setattr(sweep.bt, "build_context", spy)
    run_sweep(golden)
    assert len(built) == 1


def test_deterministic(golden):
    assert rpc.dumps(run_sweep(golden)) == rpc.dumps(run_sweep(golden))


def test_train_end_on_period_edges(golden):
    # start <= train_end < end: a one-day train or test period is allowed (metrics mostly null)
    r = run_sweep(golden, split={"train_end": DAYS[0]})
    assert r["rows"][2]["train"]["sharpe"] is None and r["rows"][2]["test"]["sharpe"] is not None
    r = run_sweep(golden, split={"train_end": DAYS[-2]})
    assert r["rows"][2]["test"]["sharpe"] is None and r["rows"][2]["train"]["sharpe"] is not None


# ---- validation over JSON-RPC ----


def handle(path, method, params):
    line = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
    return json.loads(rpc.Server(path).handle(line.encode()))


def params(**changes):
    p = {"rule": SWEEP_RULE, "grid": GRID, "split": SPLIT, "as_of": AS_OF}
    p.update(changes)
    return p


def test_rpc_success(tmp_path):
    path = str(tmp_path / "s.db")
    make_db(path).close()
    resp = handle(path, "backtest_sweep", params())
    assert "error" not in resp
    assert rpc.dumps(resp["result"]) == rpc.dumps(run_sweep(sqlite3.connect(path)))


@pytest.mark.parametrize(
    ("p", "message"),
    [
        (params(grid={"n": list(range(1, 16)), "t": list(range(14))}), "grid too large: 210 > 200"),
        (params(grid={"n": [2], "x": [1]}), "grid key not used in signal: x"),
        (params(grid={"n": []}), "grid.n must be a non-empty list of numbers"),
        (params(grid={"n": [2, "3"]}), "grid.n must be a non-empty list of numbers"),
        (params(grid={"n": [True]}), "grid.n must be a non-empty list of numbers"),
        (params(grid={"n": 2}), "grid.n must be a non-empty list of numbers"),
        (params(grid=[]), "grid must be an object"),
        (params(grid={}), "grid must have at least one parameter"),
        (params(split={"train_end": "2026-01-04"}), "split.train_end"),  # before period.start
        (params(split={"train_end": DAYS[-1]}), "split.train_end"),  # == period.end
        (params(split={"train_end": "2026-1-6"}), "split.train_end must be a date"),
        (params(split={}), "missing field: split.train_end"),
        (params(split={"train_end": "2026-02-27", "x": 1}), "unknown field: split.x"),
        (params(grid={"n": [0]}), "signal error at"),  # window size out of range in one combination
        ({"rule": SWEEP_RULE, "grid": GRID, "as_of": AS_OF}, "missing field: split"),
        (params(extra=1), "unknown field: extra"),
        (params(rule={**SWEEP_RULE, "asset": "NOPE"}), "unknown asset: NOPE"),
        (params(as_of="2026-06-01"), "as_of"),
        (params(rule={**SWEEP_RULE, "params": []}), "params must be an object"),
    ],
)
def test_rpc_invalid(tmp_path, p, message):
    path = str(tmp_path / "s.db")
    make_db(path).close()
    resp = handle(path, "backtest_sweep", p)
    assert resp["error"]["code"] == -32602, resp
    assert message in resp["error"]["message"]


def test_grid_value_overrides_missing_default(golden):
    # a grid key need not be in rule.params
    rule = {**SWEEP_RULE, "params": {"t": 0.5}}
    r = run_sweep(golden, rule=rule, grid={"n": [2, 5]})
    assert [row["params"] for row in r["rows"]] == [{"n": 2, "t": 0.5}, {"n": 5, "t": 0.5}]


def test_revised_views_not_rebuilt_per_combination(golden, monkeypatch):
    """A later vintage (v2 = 0) of every test:sig obs makes the series revised -> slow path.

    v2 of day d is published at d 20:30Z. On EST days (to 03-06) asof(d) = 21:00Z sees it: the signal is
    false all through the train period. On EDT days (from 03-09) asof(d) = 20:00Z still sees v1 = 1 for d,
    so the test period trades. A cache returning a view from the wrong vintage interval changes this.
    """
    golden.executemany(
        "INSERT INTO observations VALUES (?,?,?,?,?,?)",
        [("test:sig", d, f"{d}T20:30:00Z", 0.0, "v2", "g") for d in DAYS],
    )
    golden.commit()
    calls = []
    orig = sweep.pit.PitSource._observations_at

    def spy(self, instant):
        calls.append((id(self), instant))
        return orig(self, instant)

    monkeypatch.setattr(sweep.pit.PitSource, "_observations_at", spy)
    r = run_sweep(golden)
    # one view per change point of test:sig at most, although 6 combinations x 2 periods evaluate it
    assert 0 < len(calls) <= 2 * len(DAYS) + 1
    assert len(set(calls)) == len(calls)
    rev = "序列 test:sig 有修订，已按每天当时能看到的版本计算"
    assert r["warnings"].count(rev) == 1  # in both the train and test warnings, kept once
    monkeypatch.undo()
    for row in r["rows"]:
        assert row["train"]["trades"] == 0 and row["train"]["exposure"] == 0.0  # v2 = 0 seen
    assert [row["test"]["trades"] for row in r["rows"]][2:] == [
        row["test"]["trades"] for row in run_sweep(golden)["rows"][2:]
    ]
    assert all(row["test"]["exposure"] > 0 for row in r["rows"][2:])  # v1 = 1 seen on EDT days
    for row in r["rows"]:  # cached views give the same numbers as fresh backtests
        assert row["train"] == single(golden, row["params"], TRAIN)["metrics"]
        assert row["test"] == single(golden, row["params"], TEST)["metrics"]


def test_signals_eval_on_edt_day_at_exactly_asof(golden):
    d = "2026-04-01"  # EDT: asof(d) = 20:00Z, when the close (stamped asof(d)) becomes visible
    assert pit.asof(d, "equity") == "2026-04-01T20:00:00Z"
    sig = 'close("TST") > 0'
    r = sweep.signals_eval(golden, "TST", sig, None, "2026-04-01T20:00:00Z")
    assert r["date"] == d and r["value"] is True
    assert r["previous"] == {"date": "2026-03-31", "value": True}
    assert (
        sweep.signals_eval(golden, "TST", sig, None, "2026-04-01T19:59:59Z")["date"] == "2026-03-31"
    )


@pytest.mark.parametrize(
    ("period", "train_end", "message"),
    [
        (
            {"start": "2026-01-03", "end": DAYS[-1]},
            "2026-01-04",
            "train period: no trading days for TST between 2026-01-03 and 2026-01-04",
        ),
        (
            {"start": DAYS[0], "end": "2026-04-26"},
            DAYS[-1],
            "test period: no trading days for TST between 2026-04-25 and 2026-04-26",
        ),
    ],
)
def test_segment_without_trading_days_is_an_error(tmp_path, period, train_end, message):
    path = str(tmp_path / "s.db")
    make_db(path).close()
    p = params(rule={**SWEEP_RULE, "period": period}, split={"train_end": train_end})
    assert handle(path, "backtest_sweep", p)["error"] == {"code": -32602, "message": message}


def test_combination_error_names_the_combination(tmp_path):
    path = str(tmp_path / "s.db")
    make_db(path).close()
    resp = handle(path, "backtest_sweep", params(grid={"n": [2, 2.5], "t": [0.5]}))
    assert resp["error"] == {
        "code": -32602,
        "message": "combination {n: 2.5, t: 0.5}: signal error at 62: window size must be an integer",
    }
