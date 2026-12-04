"""Backtest engine tests. Every expected number is worked out by hand below, not by the engine."""

import copy
import json
import math
import sqlite3

import pytest
from conftest import Server

from houseview_dataengine import backtest as bt
from houseview_dataengine import db, rpc

# Ten January 2026 trading days (EST, so asof(d) = d 21:00Z). Day k is DAYS[k-1].
DAYS = [
    "2026-01-05",
    "2026-01-06",
    "2026-01-07",
    "2026-01-08",
    "2026-01-09",
    "2026-01-12",
    "2026-01-13",
    "2026-01-14",
    "2026-01-15",
    "2026-01-16",
]
OPENS = [100.0, 100.0, 102.0, 105.0, 104.0, 107.0, 110.0, 108.0, 106.0, 109.0]
CLOSES = [100.0, 101.0, 104.0, 103.0, 106.0, 108.0, 109.0, 107.0, 105.0, 112.0]
# signal true on day 2..5, false on 6..7, true again on 8..10
SIG = [0.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0, 1.0, 1.0, 1.0]

AS_OF = "2026-01-20T00:00:00Z"
RULE = {
    "asset": "TST",
    "signal": 'series("test:sig") > 0.5',
    "entry": "signal_true",
    "exit": "signal_false",
    "execution": "next_open",
    "costs": {"fee_bps": 10, "slippage_bps": 10},
    "period": {"start": "2026-01-05", "end": "2026-01-16"},
    "benchmark": "buy_and_hold",
}

SAMPLE_1 = "样本太少：只有 1 笔交易，结论不可靠"
REVISED_SIG = "序列 test:sig 有修订，已按每天当时能看到的版本计算"


def make_db(
    path,
    opens=OPENS,
    closes=CLOSES,
    sig=SIG,
    split=None,
    extra=(),
    drop=(),
):
    """File DB with the TST equity and the test:sig series. None in opens/closes = NULL value row.

    drop: (series_id, obs_date) pairs left out entirely. extra: more observation tuples.
    """
    con = sqlite3.connect(path)
    con.executescript(db.sql("schema_series.sql"))
    rows = []

    def add(sid, d, avail, value, vintage="", fetched="2026-01-31T00:00:00Z"):
        if (sid, d) not in drop:
            rows.append((sid, d, avail, value, vintage, fetched))

    for d, o, c, s in zip(DAYS, opens, closes, sig, strict=True):
        add("yahoo:TST:open_raw", d, f"{d}T14:30:00Z", o)
        add("yahoo:TST:close_raw", d, f"{d}T21:00:00Z", c)
        add("test:sig", d, f"{d}T20:00:00Z", s)
    # history before the period (not counted in first_obs)
    add("yahoo:TST:close_raw", "2026-01-02", "2026-01-02T21:00:00Z", 99.0)
    add("test:sig", "2026-01-02", "2026-01-02T20:00:00Z", 0.0)
    series = [
        ("yahoo:TST:open_raw", "TST open", "yahoo", "USD", "daily", None, "h-yahoo", ""),
        ("yahoo:TST:close_raw", "TST close", "yahoo", "USD", "daily", None, "h-yahoo", ""),
        ("test:sig", "signal", "user", "x", "daily", "P0D", "h-sig", ""),
    ]
    if split is not None:
        ex, ratio = split
        add("yahoo:TST:split", ex, f"{ex}T14:30:00Z", ratio)
        series.append(("yahoo:TST:split", "TST split", "yahoo", "x", "event", None, "", ""))
    rows.extend(extra)
    con.executemany("INSERT INTO observations VALUES (?,?,?,?,?,?)", rows)
    con.executemany("INSERT INTO series VALUES (?,?,?,?,?,?,?,?)", series)
    con.commit()
    return con


@pytest.fixture
def golden(tmp_path):
    return make_db(str(tmp_path / "g.db"))


def run(con, rule=RULE, as_of=AS_OF):
    return bt.run_backtest(con, copy.deepcopy(rule), as_of)


def approx(x):
    return pytest.approx(x, rel=1e-12, abs=1e-12)


# ---- hand arithmetic for the golden case (fee 10 bps = 0.001, slippage 10 bps = 0.001) ----
# Trade 1: signal turns true at the day-2 close -> buy at the day-3 open 102.
E1 = 102 * 1.001  # fill 102.102 (open x (1 + slippage))
SH1 = 10000 / (E1 * 1.001)  # all cash: notional = 10000/1.001, fee = notional x 0.001 -> 97.8434...
# Signal false at the day-6 close -> sell at the day-7 open 110.
X1 = 110 * 0.999  # fill 109.89 (open x (1 - slippage))
C2 = SH1 * X1 * (1 - 0.001)  # proceeds after the 0.001 fee = 10741.25...
PNL1 = C2 - 10000  # +741.25..., a win
# Trade 2: signal true again at the day-8 close -> buy at the day-9 open 106, held to the end.
E2 = 106 * 1.001  # 106.106
SH2 = C2 / (E2 * 1.001)
PNL2 = SH2 * 112 - C2  # open trade valued at the last close, no exit costs
EQUITY = [
    10000.0,  # d1 flat
    10000.0,  # d2 flat (the order is placed at this close)
    SH1 * 104,  # d3
    SH1 * 103,  # d4
    SH1 * 106,  # d5
    SH1 * 108,  # d6
    C2,  # d7 sold at the open, flat at the close
    C2,  # d8
    SH2 * 105,  # d9
    SH2 * 112,  # d10
]
TOTAL_RETURN = SH2 * 112 / 10000 - 1
# Drawdowns: d4 103/104-1 = -0.96%; d9 SH2*105/C2 - 1 = 105/(106*1.001*1.001) - 1 = -1.14% (deepest)
MAX_DD = 105 / (106 * 1.001 * 1.001) - 1
# Benchmark: buy at the open of day 2 (100) with buy costs, hold to the day-10 close.
SHB = 10000 / (100 * 1.001 * 1.001)
BENCH = [10000.0] + [SHB * c for c in CLOSES[1:]]
BENCH_DD = 105 / 109 - 1  # peak at the day-7 close 109, trough at the day-9 close 105


def hand_sharpe(eq):
    """Sharpe straight from the formula: r_i = E_i/E_{i-1} - 1; mean(r)/std(r, ddof=1) x sqrt(252)."""
    r = [eq[i] / eq[i - 1] - 1 for i in range(1, len(eq))]
    mean = sum(r) / len(r)
    var = sum((x - mean) ** 2 for x in r) / (len(r) - 1)
    return mean / math.sqrt(var) * math.sqrt(252)


# Calendar days 2026-01-05 -> 2026-01-16 = 11, so cagr = (E_10 / E_1) ** (365.25 / 11) - 1.
CAGR = (EQUITY[-1] / 10000) ** (365.25 / 11) - 1
BENCH_CAGR = (SHB * 112 / 10000) ** (365.25 / 11) - 1  # = 39.312096052 (reviewer, independently)
SHARPE = hand_sharpe(EQUITY)  # = 9.351386961109 (reviewer, independently)
BENCH_SHARPE = hand_sharpe(BENCH)  # = 7.409175525957 (reviewer, independently)


def close_to(x):
    return pytest.approx(x, rel=1e-9, abs=1e-9)


def test_hand_values_match_independent_review():
    assert SHARPE == close_to(9.351386961109)
    assert BENCH_SHARPE == close_to(7.409175525957)
    assert BENCH_CAGR == close_to(39.312096052)


def test_golden_trades(golden):
    r = run(golden)
    t1, t2 = r["trades"]
    assert t1["entry_date"] == "2026-01-07" and t1["exit_date"] == "2026-01-13"
    assert t1["entry_price"] == approx(E1) and t1["exit_price"] == approx(X1)
    assert t1["shares"] == approx(SH1)
    assert t1["pnl"] == approx(PNL1) and t1["return"] == approx(PNL1 / 10000)
    assert t1["open"] is False
    assert t2["entry_date"] == "2026-01-15" and t2["entry_price"] == approx(E2)
    assert t2["exit_date"] is None and t2["exit_price"] is None
    assert t2["shares"] == approx(SH2)
    assert t2["pnl"] == approx(PNL2) and t2["return"] == approx(PNL2 / C2)
    assert t2["open"] is True
    assert list(t1) == [
        "entry_date",
        "entry_price",
        "exit_date",
        "exit_price",
        "shares",
        "pnl",
        "return",
        "open",
    ]


def test_golden_equity_and_metrics(golden):
    r = run(golden)
    assert [e["date"] for e in r["equity"]] == DAYS
    assert [e["value"] for e in r["equity"]] == [approx(v) for v in EQUITY]
    mt = r["metrics"]
    assert mt["total_return"] == approx(TOTAL_RETURN)
    assert mt["max_drawdown"] == approx(MAX_DD)
    assert mt["exposure"] == 0.6  # held at the close on d3,d4,d5,d6,d9,d10 = 6/10
    assert mt["trades"] == 1  # the open trade is not counted
    assert mt["win_rate"] == 1.0  # 1 closed trade, PNL1 > 0
    assert mt["cagr"] == close_to(CAGR)
    assert mt["sharpe"] == close_to(SHARPE)
    assert r["asset"] == "TST" and r["kind"] == "equity"
    assert r["period"] == {"start": "2026-01-05", "end": "2026-01-16"}
    assert r["days"] == 10
    assert r["warmup_end"] == "2026-01-05"
    assert r["warnings"] == [SAMPLE_1]
    assert list(r) == [
        "asset",
        "kind",
        "period",
        "days",
        "warmup_end",
        "metrics",
        "benchmark",
        "trades",
        "equity",
        "benchmark_equity",
        "warnings",
        "data",
    ]


def test_golden_benchmark(golden):
    r = run(golden)
    assert [e["date"] for e in r["benchmark_equity"]] == DAYS
    assert [e["value"] for e in r["benchmark_equity"]] == [approx(v) for v in BENCH]
    b = r["benchmark"]
    assert b["total_return"] == approx(SHB * 112 / 10000 - 1)
    assert b["max_drawdown"] == approx(BENCH_DD)
    assert b["cagr"] == close_to(BENCH_CAGR)
    assert b["sharpe"] == close_to(BENCH_SHARPE)
    assert b["exposure"] == 0.9  # held from the day-2 close on
    assert b["trades"] == 0 and b["win_rate"] is None  # no closed trade


def test_golden_data_notes(golden):
    r = run(golden)
    assert r["data"] == [
        {
            "id": "test:sig",
            "source": "user",
            "first_obs": "2026-01-05",
            "last_obs": "2026-01-16",
            "release_lag": "P0D",
            "revised": False,
            "connector_hash": "h-sig",
        },
        {
            "id": "yahoo:TST:close_raw",
            "source": "yahoo",
            "first_obs": "2026-01-05",
            "last_obs": "2026-01-16",
            "release_lag": None,
            "revised": False,
            "connector_hash": "h-yahoo",
        },
        {
            "id": "yahoo:TST:open_raw",
            "source": "yahoo",
            "first_obs": "2026-01-05",
            "last_obs": "2026-01-16",
            "release_lag": None,
            "revised": False,
            "connector_hash": "h-yahoo",
        },
    ]


# ---- split while holding: 1-for-4 on day 5, raw prices from day 5 on are a quarter ----


def test_open_trade_entry_price_adjusted_to_last_day(tmp_path):
    # split on day 10 while the second trade (entered day 9 at 106.106) is still open
    opens = OPENS[:9] + [OPENS[9] / 4]
    closes = CLOSES[:9] + [CLOSES[9] / 4]
    con = make_db(str(tmp_path / "s.db"), opens=opens, closes=closes, split=("2026-01-16", 4.0))
    t2 = run(con)["trades"][1]
    assert t2["open"] is True
    assert t2["shares"] == approx(SH2 * 4) and t2["entry_price"] == approx(E2 / 4)
    assert t2["shares"] * t2["entry_price"] * 1.001 == close_to(C2)


def test_split_while_holding(tmp_path):
    opens = OPENS[:4] + [o / 4 for o in OPENS[4:]]
    closes = CLOSES[:4] + [c / 4 for c in CLOSES[4:]]
    con = make_db(str(tmp_path / "s.db"), opens=opens, closes=closes, split=("2026-01-09", 4.0))
    r = run(con)
    t1, t2 = r["trades"]
    # shares x4 on the ex-date before the open; prices /4: every equity value is unchanged
    # (x4 and /4 are exact in binary floating point), so there is no jump from day 4 to day 5.
    assert t1["shares"] == approx(SH1 * 4)
    # one share basis per trade, the exit date's: the raw 102.102 entry fill is adjusted by the split
    assert t1["entry_price"] == approx(E1 / 4)
    # shares x entry_price x (1 + fee) = cash committed; shares x exit_price x (1 - fee) = proceeds
    assert t1["shares"] * t1["entry_price"] * 1.001 == close_to(10000)
    assert t1["shares"] * t1["exit_price"] * 0.999 == close_to(C2)
    assert t1["exit_price"] == approx(X1 / 4)  # 27.5 x 0.999
    assert t1["pnl"] == approx(PNL1)
    assert t2["shares"] == approx(SH2 * 4) and t2["entry_price"] == approx(E2 / 4)
    vals = [e["value"] for e in r["equity"]]
    assert vals == [approx(v) for v in EQUITY]
    assert vals[4] / vals[3] == approx(106 / 103)  # day 4 -> day 5: price move only
    assert [e["value"] for e in r["benchmark_equity"]] == [approx(v) for v in BENCH]
    ids = [d["id"] for d in r["data"]]
    assert ids == ["test:sig", "yahoo:TST:close_raw", "yahoo:TST:open_raw", "yahoo:TST:split"]
    assert r["data"][3]["connector_hash"] is None  # stored as "" in the series table


def test_missing_close_on_ex_date_carries_split_adjusted_close(tmp_path):
    opens = OPENS[:4] + [o / 4 for o in OPENS[4:]]
    closes = CLOSES[:4] + [None] + [c / 4 for c in CLOSES[5:]]
    con = make_db(str(tmp_path / "s.db"), opens=opens, closes=closes, split=("2026-01-09", 4.0))
    vals = [e["value"] for e in run(con)["equity"]]
    # day 5 close missing: carry day 4's 103 adjusted by the split, (SH1 x 4) x (103 / 4)
    assert vals[4] == approx(SH1 * 103)
    assert vals[5] == approx(SH1 * 108)


def test_missing_close_carries_forward(tmp_path):
    closes = CLOSES[:3] + [None] + CLOSES[4:]
    con = make_db(str(tmp_path / "c.db"), closes=closes)
    r = run(con)
    assert r["days"] == 10  # a NULL close row still makes a trading day
    assert r["equity"][3]["value"] == approx(SH1 * 104)  # day 3's close carried


def test_missing_open_fills_at_next_open(tmp_path):
    con = make_db(str(tmp_path / "o.db"), drop={("yahoo:TST:open_raw", "2026-01-07")})
    r = run(con)
    t1 = r["trades"][0]
    # no open on day 3: the buy (signal still true) fills at the day-4 open 105
    assert t1["entry_date"] == "2026-01-08"
    assert t1["entry_price"] == approx(105 * 1.001)
    assert r["equity"][2]["value"] == 10000.0


def test_missing_open_null_value_fills_at_next_open(tmp_path):
    opens = OPENS[:2] + [None] + OPENS[3:]
    r = run(make_db(str(tmp_path / "o.db"), opens=opens))
    assert r["trades"][0]["entry_date"] == "2026-01-08"


def test_reversed_signal_before_fill_cancels_order(tmp_path):
    # true on day 2, no open on day 3, false again at the day-3 close: no trade at all
    sig = [0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]
    con = make_db(str(tmp_path / "o.db"), sig=sig, drop={("yahoo:TST:open_raw", "2026-01-07")})
    assert run(con)["trades"] == []


# ---- look-ahead ----


def test_revised_signal_delays_entry(tmp_path):
    # day 2's signal value is first published as 0 and revised to 1 only at the day-3 close
    sig = [0.0, 0.0] + SIG[2:]
    revision = ("test:sig", "2026-01-06", "2026-01-07T20:00:00Z", 1.0, "v2", "2026-01-31T00:00:00Z")
    con = make_db(str(tmp_path / "r.db"), sig=sig, extra=[revision])
    r = run(con)
    t1 = r["trades"][0]
    # signal first true at the day-3 close -> buy at the day-4 open 105, not the day-3 open
    assert t1["entry_date"] == "2026-01-08"
    assert t1["entry_price"] == approx(105 * 1.001)
    assert r["warnings"] == [SAMPLE_1, REVISED_SIG]
    assert next(d for d in r["data"] if d["id"] == "test:sig")["revised"] is True


def test_revised_execution_price_does_not_warn(tmp_path):
    rev = ("yahoo:TST:open_raw", "2026-01-07", "2026-01-08T00:00:00Z", 102.0, "v2", "2026-01-31")
    r = run(make_db(str(tmp_path / "r.db"), extra=[rev]))
    assert r["warnings"] == [SAMPLE_1]
    assert next(d for d in r["data"] if d["id"] == "yahoo:TST:open_raw")["revised"] is True


def test_signal_on_period_end_does_not_trade(tmp_path):
    sig = [0.0] * 9 + [1.0]
    r = run(make_db(str(tmp_path / "e.db"), sig=sig))
    assert r["trades"] == []
    assert [e["value"] for e in r["equity"]] == [10000.0] * 10
    assert r["warnings"][0] == "样本太少：只有 0 笔交易，结论不可靠"


def test_next_day_after_period_end_is_not_used(tmp_path):
    # signal true on day 9 only; period ends on day 9 although day 10 exists in the data
    sig = [0.0] * 8 + [1.0, 1.0]
    rule = {**RULE, "period": {"start": "2026-01-05", "end": "2026-01-15"}}
    r = run(make_db(str(tmp_path / "e.db"), sig=sig), rule)
    assert r["days"] == 9 and r["trades"] == []


def test_prices_after_as_of_are_not_used(tmp_path):
    # as_of 15:00Z on day 10: its open (14:30Z) is visible but its close (21:00Z) is not,
    # so day 10 is not a trading day and the day-9 signal cannot fill on it.
    sig = [0.0] * 8 + [1.0, 1.0]
    r = run(make_db(str(tmp_path / "e.db"), sig=sig), RULE, "2026-01-16T15:00:00Z")
    assert r["days"] == 9 and r["trades"] == []
    assert r["equity"][-1]["date"] == "2026-01-15"


def test_benchmark_buy_timing_and_cost(tmp_path):
    r = run(make_db(str(tmp_path / "b.db"), drop={("yahoo:TST:open_raw", "2026-01-06")}))
    # no open on day 2: the benchmark buys at the day-3 open 102 with buy costs
    shb = 10000 / (102 * 1.001 * 1.001)
    vals = [e["value"] for e in r["benchmark_equity"]]
    assert vals[:2] == [10000.0, 10000.0]
    assert vals[2:] == [approx(shb * c) for c in CLOSES[2:]]


def test_short_period_benchmark_is_null(tmp_path):
    rule = {**RULE, "period": {"start": "2026-01-16", "end": "2026-01-17"}}
    r = run(make_db(str(tmp_path / "b.db")), rule)
    assert r["days"] == 1
    assert r["benchmark"] == {
        "total_return": None,
        "cagr": None,
        "max_drawdown": None,
        "sharpe": None,
        "win_rate": None,
        "trades": 0,
        "exposure": None,
    }
    assert r["metrics"]["total_return"] == 0.0


def test_crypto_asset(tmp_path):
    con = sqlite3.connect(str(tmp_path / "c.db"))
    con.executescript(db.sql("schema_series.sql"))
    rows = []
    for d, o, c, s in zip(DAYS, OPENS, CLOSES, SIG, strict=True):
        nxt = f"{d[:8]}{int(d[8:]) + 1:02d}T00:00:00Z"
        rows.append(("coinbase:XC-USD:open", d, f"{d}T00:00:00Z", o, "", "f"))
        rows.append(("coinbase:XC-USD:close", d, nxt, c, "", "f"))
        rows.append(("test:sig", d, f"{d}T20:00:00Z", s, "", "f"))
    con.executemany("INSERT INTO observations VALUES (?,?,?,?,?,?)", rows)
    con.commit()
    r = run(con, {**RULE, "asset": "XC"})
    assert r["kind"] == "crypto"
    assert [e["value"] for e in r["equity"]] == [approx(v) for v in EQUITY]
    assert [d["id"] for d in r["data"]] == [
        "coinbase:XC-USD:close",
        "coinbase:XC-USD:open",
        "test:sig",
    ]
    assert r["data"][0]["source"] is None and r["data"][0]["connector_hash"] is None


def test_price_signal_warmup(golden):
    rule = {**RULE, "signal": 'close("TST") > sma(close("TST"), 3)'}
    r = run(golden, rule)
    # sma(3) needs 3 closes: 01-02 (99), 01-05, 01-06 -> first value on 01-06
    assert r["warmup_end"] == "2026-01-06"


# ---- determinism ----


def test_deterministic_in_process_and_subprocess(tmp_path):
    path = str(tmp_path / "d.db")
    make_db(path, split=None).close()
    con = sqlite3.connect(path)
    a = rpc.dumps(run(con))
    b = rpc.dumps(run(con))
    assert a == b
    s = Server(path)
    try:
        resp = s.call("backtest_run", {"rule": RULE, "as_of": AS_OF})
        s.close()
    finally:
        if s.proc.poll() is None:
            s.proc.kill()
    assert rpc.dumps(resp["result"]) == a


# ---- validation and errors ----


def handle(path, params):
    line = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "backtest_run", "params": params})
    return json.loads(rpc.Server(path).handle(line.encode()))


def rule_with(**changes):
    r = copy.deepcopy(RULE)
    for k, v in changes.items():
        if v is _DELETE:
            del r[k]
        else:
            r[k] = v
    return r


_DELETE = object()


@pytest.mark.parametrize(
    ("rule", "as_of", "needle"),
    [
        (rule_with(extra=1), AS_OF, "unknown field: extra"),
        (rule_with(asset=_DELETE), AS_OF, "missing field: asset"),
        (rule_with(signal=_DELETE), AS_OF, "missing field: signal"),
        (rule_with(period=_DELETE), AS_OF, "missing field: period"),
        (rule_with(entry="signal_cross"), AS_OF, "entry must be"),
        (rule_with(exit="x"), AS_OF, "exit must be"),
        (rule_with(execution="close"), AS_OF, "execution must be"),
        (rule_with(benchmark="spy"), AS_OF, "benchmark must be"),
        (rule_with(costs={"fee_bps": 101, "slippage_bps": 5}), AS_OF, "fee_bps"),
        (rule_with(costs={"fee_bps": 1, "slippage_bps": -1}), AS_OF, "slippage_bps"),
        (rule_with(costs={"fee_bps": True}), AS_OF, "fee_bps"),
        (rule_with(costs={"fee": 1}), AS_OF, "unknown field: costs.fee"),
        (rule_with(period={"start": "2026-01-16", "end": "2026-01-16"}), AS_OF, "before"),
        (rule_with(period={"start": "2026-01-05"}), AS_OF, "missing field: period.end"),
        (rule_with(period={"start": "2026-1-5", "end": "2026-01-16"}), AS_OF, "YYYY-MM-DD"),
        (rule_with(period={"start": "2026-01-05", "end": "2026-02-30"}), AS_OF, "YYYY-MM-DD"),
        (RULE, "2026-01-15T23:59:59Z", "period.end"),
        (RULE, "2026-01-20", "as_of"),
        (rule_with(signal='series("test:sig") >'), AS_OF, "signal error at 20:"),
        (rule_with(signal='series("test:sig") + 1'), AS_OF, "boolean"),
        (rule_with(signal="x" * 501), AS_OF, "signal error at 500:"),
        (rule_with(signal='series("nope:x") > 1'), AS_OF, "nope:x"),
        (rule_with(signal='close("ZZZ") > 1'), AS_OF, "ZZZ"),
        (rule_with(signal='close("TST") > {n}'), AS_OF, "missing parameter 'n'"),
        (rule_with(params={"n": "x"}), AS_OF, "params.n"),
        (rule_with(asset="NOPE"), AS_OF, "NOPE"),
        (rule_with(asset=1), AS_OF, "asset must be"),
    ],
)
def test_invalid_rules(tmp_path, rule, as_of, needle):
    path = str(tmp_path / "v.db")
    make_db(path).close()
    r = handle(path, {"rule": rule, "as_of": as_of})
    assert r["error"]["code"] == -32602, r
    assert needle in r["error"]["message"]
    with pytest.raises(bt.RuleError):
        bt.run_backtest(sqlite3.connect(path), copy.deepcopy(rule), as_of)


def test_unknown_series_reports_id(tmp_path):
    path = str(tmp_path / "v.db")
    make_db(path).close()
    r = handle(path, {"rule": rule_with(signal='series("gpu:h100") > 2.1'), "as_of": AS_OF})
    assert r["error"] == {"code": -32602, "message": "unknown series: gpu:h100"}


def test_missing_open_series_is_unknown(tmp_path):
    path = str(tmp_path / "v.db")
    con = make_db(path)
    con.execute("DELETE FROM observations WHERE series_id = 'yahoo:TST:open_raw'")
    con.execute("DELETE FROM series WHERE id = 'yahoo:TST:open_raw'")
    con.commit()
    r = handle(path, {"rule": RULE, "as_of": AS_OF})
    assert r["error"] == {"code": -32602, "message": "unknown series: yahoo:TST:open_raw"}


@pytest.mark.parametrize(
    ("params", "needle"),
    [
        ({"rule": RULE}, "missing field: as_of"),
        ({"as_of": AS_OF}, "missing field: rule"),
        ({"rule": RULE, "as_of": AS_OF, "x": 1}, "unknown field: x"),
        ([RULE, AS_OF], "params must be an object"),
        ({"rule": [], "as_of": AS_OF}, "rule must be an object"),
    ],
)
def test_invalid_params(tmp_path, params, needle):
    path = str(tmp_path / "v.db")
    make_db(path).close()
    r = handle(path, params)
    assert r["error"]["code"] == -32602 and needle in r["error"]["message"]


def test_defaults_apply(golden):
    rule = {k: v for k, v in RULE.items() if k in ("asset", "signal", "period")}
    r = run(golden, rule)
    # defaults fee 1 bp, slippage 5 bp: first buy at 102 x 1.0005
    assert r["trades"][0]["entry_price"] == approx(102 * 1.0005)


def test_params_substitute(golden):
    rule = {**RULE, "signal": 'series("test:sig") > {t}', "params": {"t": 0.5}}
    assert rpc.dumps(run(golden, rule)) == rpc.dumps(run(golden))


def test_database_not_found_over_rpc(server):
    r = server.call("backtest_run", {"rule": RULE, "as_of": AS_OF})
    assert r["error"] == {"code": -32602, "message": "database not found"}


def test_period_end_after_as_of_names_the_cutoff(tmp_path):
    path = str(tmp_path / "v.db")
    make_db(path).close()
    r = handle(path, {"rule": RULE, "as_of": "2026-01-15T23:59:59Z"})
    assert r["error"] == {
        "code": -32602,
        "message": "period.end must not be after 2026-01-15 (data cutoff)",
    }


def test_period_without_trading_days_is_an_error(tmp_path):
    path = str(tmp_path / "v.db")
    make_db(path).close()
    rule = rule_with(period={"start": "2026-01-17", "end": "2026-01-18"})  # a weekend
    r = handle(path, {"rule": rule, "as_of": AS_OF})
    assert r["error"] == {
        "code": -32602,
        "message": "no trading days for TST between 2026-01-17 and 2026-01-18",
    }


def test_period_start_before_the_data_starts_at_the_first_close(golden):
    """The backtest skill relies on this: an early period.start is fine and the real start is reported."""
    res = run(golden, {**RULE, "period": {"start": "2000-01-01", "end": "2026-01-16"}})
    assert res["period"] == {"start": "2000-01-01", "end": "2026-01-16"}
    assert res["equity"][0]["date"] == "2026-01-02"
    close = next(d for d in res["data"] if d["id"] == "yahoo:TST:close_raw")
    assert close["first_obs"] == "2026-01-02"
