import math
from datetime import date

import pytest

from houseview_dataengine import metrics as m

NAN_OK = math.isnan

# A fixed equity curve: 100 -> 110 -> 99 -> 120 over 2020-01-01 .. 2020-12-31 (365 calendar days).
DATES = [date(2020, 1, 1), date(2020, 1, 2), date(2020, 1, 3), date(2020, 12, 31)]
EQ = [100.0, 110.0, 99.0, 120.0]


def test_cagr_by_formula():
    # E_end / E_start = 120 / 100 = 1.2; calendar days = 2020-12-31 - 2020-01-01 = 365
    expected = 1.2 ** (365.25 / 365) - 1
    assert m.cagr(DATES, EQ) == pytest.approx(expected, rel=0, abs=1e-12)


def test_sharpe_by_formula():
    # daily returns: 110/100-1 = 0.1, 99/110-1 = -0.1, 120/99-1 = 21/99
    r = [0.1, -0.1, 21 / 99]
    mean = (0.1 - 0.1 + 21 / 99) / 3  # = 7/99
    var = ((0.1 - mean) ** 2 + (-0.1 - mean) ** 2 + (21 / 99 - mean) ** 2) / (3 - 1)  # ddof=1
    assert r[2] == pytest.approx(120 / 99 - 1, abs=1e-15)
    expected_equity = mean / math.sqrt(var) * math.sqrt(252)
    expected_crypto = mean / math.sqrt(var) * math.sqrt(365)
    assert m.sharpe(EQ, "equity") == pytest.approx(expected_equity, rel=0, abs=1e-12)
    assert m.sharpe(EQ, "crypto") == pytest.approx(expected_crypto, rel=0, abs=1e-12)


def test_total_return_and_drawdown():
    assert m.total_return(EQ) == pytest.approx(0.2, abs=1e-15)
    # peak 110, trough 99: 99/110 - 1 = -0.1
    assert m.max_drawdown(EQ) == pytest.approx(-0.1, abs=1e-15)
    assert m.max_drawdown([100.0, 101.0, 102.0]) == 0.0


def test_win_rate_and_exposure():
    assert m.win_rate([10.0, -5.0, 0.0, 3.0]) == 0.5  # 0 is not a win
    assert NAN_OK(m.win_rate([]))
    assert m.exposure([True, False, False, True]) == 0.5


def test_degenerate_curves_are_nan_not_errors():
    assert NAN_OK(m.sharpe([100.0, 100.0, 100.0], "equity"))  # std 0
    assert NAN_OK(m.sharpe([100.0, 101.0], "equity"))  # one return: ddof=1 undefined
    assert NAN_OK(m.cagr([date(2020, 1, 1)], [100.0]))  # zero calendar days
    assert NAN_OK(m.total_return([]))
    assert NAN_OK(m.max_drawdown([]))
    assert NAN_OK(m.exposure([]))


def test_summary_keys_and_values():
    s = m.summary(DATES, EQ, [False, True, True, False], [5.0], "equity")
    assert list(s) == [
        "total_return",
        "cagr",
        "max_drawdown",
        "sharpe",
        "win_rate",
        "trades",
        "exposure",
    ]
    assert s["trades"] == 1 and s["win_rate"] == 1.0 and s["exposure"] == 0.5
    assert s["cagr"] == m.cagr(DATES, EQ) and s["sharpe"] == m.sharpe(EQ, "equity")
