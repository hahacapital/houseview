import functools
import itertools
import math
import random
from datetime import date, timedelta

import pytest
from conftest import DAYS, rows_for

from houseview_dataengine import evaluate as ev
from houseview_dataengine import pit
from houseview_dataengine.expr import Binary, ExprError, Num, Source, Window, parse, sources

D = [date.fromisoformat(d) for d in DAYS]
NAN = None  # how non-finite values appear in EvalResult.values


def kind_of(src: Source) -> str:
    return "crypto" if src.arg == "XYZ" else "equity"


def build(con, node):
    return {
        s: pit.PitSource(s, rows_for(con, pit.source_ids(s.fn, s.arg, kind_of(s))))
        for s in sources(node)
    }


def run(con, text, days, kind="equity", **kw):
    node = parse(text, {})
    return ev.evaluate(node, build(con, node), days, kind, **kw)


def daily_rows(sid, values, start=date(2026, 1, 5), hour="12:00:00"):
    out = []
    for i, v in enumerate(values):
        d = (start + timedelta(days=i)).isoformat()
        out.append((sid, d, v, f"{d}T{hour}Z", "", "f"))
    return out


def pits(node, rows, cls=pit.PitSource):
    """PitSource per source of node, fed only the rows of its own series ids (equity layout)."""
    out = {}
    for s in sources(node):
        ids = set(pit.source_ids(s.fn, s.arg, "equity"))
        out[s] = cls(s, [r for r in rows if r[0] in ids])
    return out


def run_rows(text, rows, days, kind="equity", **kw):
    node = parse(text, {})
    return ev.evaluate(node, pits(node, rows), days, kind, **kw)


# --- split handling -----------------------------------------------------------------------------


@pytest.mark.parametrize("force_slow", [False, True])
def test_sma_across_split(con, force_slow):
    r = run(con, 'close("ABC") > sma(close("ABC"), 3)', D, force_slow=force_slow)
    # before split: (104+106+108)/3; on ex-date: (106/4+108/4+27.5)/3; after: (27+27.5+28)/3
    assert r.values["0.rhs"] == [NAN, NAN, 102.0, 104.0, 106.0, 27.0, 27.5]
    assert r.values["0.lhs"] == [100.0, 102.0, 104.0, 106.0, 108.0, 27.5, 28.0]
    # no spurious cross on the ex-date: unadjusted sma would be 80.5 > 27.5
    assert r.signal == [False, False, True, True, True, True, True]
    assert r.warmup_end == D[2]


def test_split_not_visible_before_ex_date(con):
    # on 01-09 the series is unadjusted; sma(close,5) at 01-09 = mean(100..108) = 104
    r = run(con, 'sma(close("ABC"), 5) > 0', D)
    assert r.values["0.lhs"] == [NAN, NAN, NAN, NAN, 104.0, 26.5, 27.0]


def test_open_source_split(con):
    r = run(con, 'open("ABC") < 1000', D)
    assert r.values["0.lhs"] == [99.0, 101.0, 103.0, 105.0, 107.0, 26.5, 27.0]


# --- revisions ----------------------------------------------------------------------------------


REV_DAYS = [date(2026, 1, 9), date(2026, 2, 9), date(2026, 2, 10), date(2026, 3, 9)]
REV_DAYS += [date(2026, 3, 10), date(2026, 3, 11)]


@pytest.mark.parametrize("force_slow", [False, True])
def test_revised_series_uses_vintage_known_then(con, force_slow):
    r = run(con, 'series("macro:M") > 2.1', REV_DAYS, force_slow=force_slow)
    # 01-09: nothing visible; 02-09: only 2025-12 = 1.0; 02-10..03-09: first print 2.0;
    # 03-10 (asof 20:00Z, after the 00:00Z revision): 2.5
    assert r.values["0.lhs"] == [NAN, 1.0, 2.0, 2.0, 2.5, 2.5]
    assert r.values["0.rhs"] == [2.1] * 6
    assert r.signal == [False, False, False, False, True, True]
    assert r.warmup_end == date(2026, 2, 9)


@pytest.mark.parametrize("force_slow", [False, True])
def test_monthly_sma_counts_observations(con, force_slow):
    r = run(con, 'sma(series("macro:M"), 2) > 1.6', REV_DAYS, force_slow=force_slow)
    # two monthly prints, not two trading days: (1+2)/2 then (1+2.5)/2
    assert r.values["0.lhs"] == [NAN, NAN, 1.5, 1.5, 1.75, 1.75]
    assert r.signal == [False, False, False, False, True, True]
    assert r.warmup_end == date(2026, 2, 10)


# --- window functions, hand-computed ------------------------------------------------------------

S5 = daily_rows("S", [1.0, 2.0, 3.0, 4.0, 5.0])
S5_DAYS = [date(2026, 1, 5) + timedelta(days=i) for i in range(5)]


@pytest.mark.parametrize(
    "text,expected",
    [
        # alpha = 2/(3+1); e = 1, 1.5, 2.25, 3.125, 4.0625; min_periods=3
        ('ema(series("S"), 3)', [NAN, NAN, 2.25, 3.125, 4.0625]),
        ('pct_change(series("S"), 2)', [NAN, NAN, 2.0, 1.0, 5 / 3 - 1]),
        ('lag(series("S"), 2)', [NAN, NAN, 1.0, 2.0, 3.0]),
        ('sma(series("S"), 2)', [NAN, 1.5, 2.5, 3.5, 4.5]),
        ('series("S")', [1.0, 2.0, 3.0, 4.0, 5.0]),
        # nested on the same observation index: pct_change(S,1) = nan,1,.5,1/3,.25
        (
            'sma(pct_change(series("S"), 1), 2)',
            [NAN, NAN, 0.75, (0.5 + (4 / 3 - 1)) / 2, ((4 / 3 - 1) + 0.25) / 2],
        ),
        ('lag(lag(series("S"), 1), 1)', [NAN, NAN, 1.0, 2.0, 3.0]),
    ],
)
@pytest.mark.parametrize("force_slow", [False, True])
def test_window_hand_cases(text, expected, force_slow):
    r = run_rows(f"{text} > -100", S5, S5_DAYS, force_slow=force_slow)
    assert r.values["0.lhs"] == expected
    first = next(i for i, v in enumerate(expected) if v is not None)
    assert r.warmup_end == S5_DAYS[first]
    assert r.signal == [v is not None for v in expected]


@pytest.mark.parametrize("force_slow", [False, True])
def test_rank_pct_hand_case(force_slow):
    rows = daily_rows("S", [3.0, 1.0, 2.0, 2.0, 5.0])
    r = run_rows('rank_pct(series("S"), 3) > 0.9', rows, S5_DAYS, force_slow=force_slow)
    # windows [3,1,2] -> 2/3; [1,2,2] -> avg rank 2.5/3; [2,2,5] -> 3/3
    assert r.values["0.lhs"] == [NAN, NAN, 2 / 3, 2.5 / 3, 1.0]
    assert r.signal == [False, False, False, False, True]


def test_warmup_never_reached():
    r = run_rows('sma(series("S"), 10) > 0', S5, S5_DAYS)
    assert r.warmup_end is None
    assert r.signal == [False] * 5
    assert r.values["0.lhs"] == [NAN] * 5


def test_warmup_end_needs_every_source():
    rows = S5 + daily_rows("T", [7.0, 8.0], start=date(2026, 1, 7))
    r = run_rows('series("S") > 0 and series("T") > 0', rows, S5_DAYS)
    assert r.warmup_end == date(2026, 1, 7)
    assert r.signal == [False, False, True, True, True]


# --- missing prices -----------------------------------------------------------------------------


@pytest.mark.parametrize("force_slow", [False, True])
def test_missing_price_carries_last_visible(force_slow):
    # day 1: row with NULL close; day 2: no row at all; day 3: 13
    rows = [
        ("yahoo:Y:close_raw", "2026-01-05", 10.0, "2026-01-05T21:00:00Z", "", "f"),
        ("yahoo:Y:close_raw", "2026-01-06", None, "2026-01-06T21:00:00Z", "", "f"),
        ("yahoo:Y:close_raw", "2026-01-08", 13.0, "2026-01-08T21:00:00Z", "", "f"),
    ]
    days = [date(2026, 1, 5) + timedelta(days=i) for i in range(4)]
    r = run_rows('close("Y") > 11', rows, days, force_slow=force_slow)
    assert r.values["0.lhs"] == [10.0, 10.0, 10.0, 13.0]
    assert r.signal == [False, False, False, True]
    # NULL rows are not observations: sma counts only valued closes
    r = run_rows('sma(close("Y"), 2) > 0', rows, days, force_slow=force_slow)
    assert r.values["0.lhs"] == [NAN, NAN, NAN, 11.5]


def test_no_rows_at_all_is_nan_not_crash():
    r = run_rows('close("Y") > 0 or 1 > 0', [], S5_DAYS)
    assert r.signal == [False] * 5  # a NaN leaf masks the day, even through `or`
    assert r.values["0.lhs"] == [NAN] * 5
    assert r.warmup_end is None


# --- NaN / arithmetic / logic rules -------------------------------------------------------------


def test_nan_comparisons_false_and_not_masked():
    r = run_rows('lag(series("S"), 1) != 99 or not (lag(series("S"), 1) == 99)', S5, S5_DAYS[:2])
    # day 0: lag is NaN -> != is False, not(==) would be True, but a NaN leaf masks the day
    assert r.signal == [False, True]
    r = run_rows('lag(series("S"), 1) != 99', S5, S5_DAYS[:2])
    assert r.signal == [False, True]


@pytest.mark.parametrize("force_slow", [False, True])
def test_not_cannot_enter_before_warmup(con, force_slow):
    r = run(con, 'not (close("ABC") < sma(close("ABC"), 3))', D, force_slow=force_slow)
    assert r.warmup_end == D[2]
    w = D.index(r.warmup_end)
    assert r.signal[:w] == [False] * w  # unmasked logic would say True (not False)
    lhs, rhs = r.values["0.lhs"], r.values["0.rhs"]
    assert r.signal[w:] == [not (a < b) for a, b in zip(lhs[w:], rhs[w:], strict=True)]
    assert r.signal == [False, False, True, True, True, True, True]


@pytest.mark.parametrize("force_slow", [False, True])
def test_late_starting_series_masks_days(force_slow):
    # S is valued from day 0; T only from day 2: `or` would be True on days 0-1 without the mask
    rows = S5 + daily_rows("T", [7.0, 8.0, 9.0], start=date(2026, 1, 7))
    r = run_rows('series("S") > 0 or series("T") > 100', rows, S5_DAYS, force_slow=force_slow)
    assert r.signal == [False, False, True, True, True]
    assert r.values["1.lhs"] == [NAN, NAN, 7.0, 8.0, 9.0]


@pytest.mark.parametrize("force_slow", [False, True])
def test_mid_series_nan_leaf_masks_day(force_slow):
    # pct_change: nan, 1, -1, 3/0 -> NaN (mid-series), 1/3
    rows = daily_rows("S", [1.0, 2.0, 0.0, 3.0, 4.0])
    r = run_rows('not (pct_change(series("S"), 1) > 5)', rows, S5_DAYS, force_slow=force_slow)
    assert r.values["0.lhs"] == [NAN, 1.0, -1.0, NAN, 4 / 3 - 1]
    assert r.signal == [False, True, True, False, True]


@pytest.mark.parametrize("force_slow", [False, True])
def test_inner_window_nan_masks_day(force_slow):
    # pct_change(S,1): nan, 1, -1, NaN (3/0), 4/3-1; ema carries over the inner NaN on day 3, but the
    # inner pct_change node is NaN there, so the day is False
    rows = daily_rows("S", [1.0, 2.0, 0.0, 3.0, 4.0])
    text = 'not (ema(pct_change(series("S"), 1), 2) > 5)'
    r = run_rows(text, rows, S5_DAYS, force_slow=force_slow)
    assert r.values["0.lhs"][3] is not None
    assert r.signal == [False, False, True, False, True]
    assert r.warmup_end == S5_DAYS[2]


@pytest.mark.parametrize("force_slow", [False, True])
def test_unseen_split_does_not_perturb_close(force_slow):
    rows = [
        ("yahoo:X:close_raw", "2026-01-05", 100.01, "2026-01-05T21:00:00Z", "", "f"),
        ("yahoo:X:close_raw", "2026-01-06", 33.34, "2026-01-06T21:00:00Z", "", "f"),
        ("yahoo:X:split", "2026-01-06", 3.0, "2026-01-06T14:30:00Z", "", "f"),
    ]
    r = run_rows('close("X") >= 100.01', rows, [date(2026, 1, 5)], force_slow=force_slow)
    assert r.values["0.lhs"] == [100.01] and r.signal == [True]
    r = run_rows('sma(close("X"), 2) > 0', rows, [date(2026, 1, 6)], force_slow=force_slow)
    assert r.values["0.lhs"] == [(100.01 / 3 + 33.34) / 2]


def test_division_by_zero_is_nan_and_no_inf_leaks():
    r = run_rows('series("S") / (series("S") - 1) > 0', S5, S5_DAYS[:3])
    assert r.values["0.lhs"] == [NAN, 2.0, 1.5]
    assert r.signal == [False, True, True]
    r = run_rows("1e308 * 10 > 0", S5, S5_DAYS[:1])
    assert r.values["0.lhs"] == [NAN] and r.signal == [False]
    # warmup is about sources/windows only
    assert r.warmup_end == S5_DAYS[0]


def test_pct_change_divide_by_zero():
    rows = daily_rows("S", [0.0, 1.0, 2.0])
    r = run_rows('pct_change(series("S"), 1) > 0', rows, S5_DAYS[:3])
    assert r.values["0.lhs"] == [NAN, NAN, 1.0]


def test_arithmetic_and_unary():
    r = run_rows('-series("S") * 2 + 1 <= -5', S5, S5_DAYS)
    assert r.values["0.lhs"] == [-1.0, -3.0, -5.0, -7.0, -9.0]
    assert r.values["0.rhs"] == [-5.0] * 5
    assert r.signal == [False, False, True, True, True]


def test_values_keys_left_to_right():
    r = run_rows('(series("S") > 1 and not (series("S") < 3)) or series("S") == 5', S5, S5_DAYS)
    assert sorted(r.values) == ["0.lhs", "0.rhs", "1.lhs", "1.rhs", "2.lhs", "2.rhs"]
    assert r.values["0.rhs"] == [1.0] * 5
    assert r.values["1.rhs"] == [3.0] * 5
    assert r.values["2.rhs"] == [5.0] * 5
    assert r.signal == [False, False, True, True, True]


def test_top_level_must_be_boolean():
    with pytest.raises(ExprError) as e:
        run_rows('series("S") + 1', S5, S5_DAYS)
    assert e.value.pos == 0


def test_empty_days():
    r = run_rows('series("S") > 0', S5, [])
    assert r.signal == [] and r.values == {"0.lhs": [], "0.rhs": []} and r.warmup_end is None


def test_deep_left_assoc_chain_is_fine():
    node = Source("series", "S")
    for _ in range(3000):
        node = Binary("+", node, Num(1.0))
    node = Binary(">", node, Num(0.0))
    r = ev.evaluate(
        node, {Source("series", "S"): pit.PitSource(Source("series", "S"), S5)}, S5_DAYS, "equity"
    )
    assert r.values["0.lhs"] == [3001.0, 3002.0, 3003.0, 3004.0, 3005.0]


def test_too_deep_raises_expr_error():
    node = Source("series", "S")
    for _ in range(20000):
        node = Window("lag", node, 1)
    node = Binary(">", node, Num(0.0))
    with pytest.raises(ExprError) as e:
        ev.evaluate(
            node,
            {Source("series", "S"): pit.PitSource(Source("series", "S"), S5)},
            S5_DAYS,
            "equity",
        )
    assert e.value.message == "expression too deep" and e.value.pos == 0


def test_deterministic():
    a = run_rows('sma(series("S"), 2) > 2 and ema(series("S"), 2) < 4.5', S5, S5_DAYS)
    b = run_rows('sma(series("S"), 2) > 2 and ema(series("S"), 2) < 4.5', S5, S5_DAYS)
    assert a == b


# --- slow path must see split ex-dates even when the split row arrived early ---------------------


def test_slow_path_recomputes_at_ex_date_without_new_row():
    rows = [
        ("yahoo:Q:close_raw", "2026-01-05", 80.0, "2026-01-05T21:00:00Z", "", "f"),
        ("yahoo:Q:split", "2026-01-08", 2.0, "2026-01-06T10:00:00Z", "", "f"),  # known early
    ]
    days = [date(2026, 1, 7), date(2026, 1, 8)]
    for force_slow in (False, True):
        r = run_rows('close("Q") > 50', rows, days, force_slow=force_slow)
        assert r.values["0.lhs"] == [80.0, 40.0], force_slow


# --- fast path vs per-change-point recompute ----------------------------------------------------


def _walk_rows(seed: int, n_days: int, late: bool):
    rng = random.Random(seed)
    start = date(2025, 1, 6)
    days = []
    d = start
    while len(days) < n_days:
        if d.weekday() < 5:
            days.append(d)
        d += timedelta(days=1)
    # non-power-of-2 ratios 4 days apart, so windows span both and division order shows in low bits
    splits = {days[150].isoformat(): 3.0, days[154].isoformat(): 7.0}
    rows = []
    adj = 50.0
    for i, day in enumerate(days):
        adj *= math.exp(rng.gauss(0, 0.02))
        ds = day.isoformat()
        factor = math.prod(r for ex, r in splits.items() if ex > ds)
        raw = adj * factor
        if rng.random() < 0.03:
            continue  # missing row
        value = None if rng.random() < 0.02 else raw
        close_av = pit.asof(day, "equity")
        if late and i % 37 == 5:  # arrives two days late, out of obs_date order
            close_av = pit.asof(days[min(i + 2, n_days - 1)], "equity")
        rows.append(("yahoo:W:close_raw", ds, value, close_av, "", "f"))
        rows.append(("yahoo:W:open_raw", ds, raw * 0.99, f"{ds}T14:30:00Z", "", "f"))
    for ex, r in splits.items():
        rows.append(("yahoo:W:split", ex, r, f"{ex}T13:00:00Z", "", "f"))
    return days, rows


WFNS = [("sma", 5), ("ema", 4), ("pct_change", 3), ("rank_pct", 6), ("lag", 2)]


def _chains(fn):
    """The source, every window function on it, and every depth-2 nesting."""
    src = f'{fn}("W")'
    out = [src] + [f"{f}({src}, {n})" for f, n in WFNS]
    out += [f"{f}({g}({src}, {m}), {n})" for (f, n), (g, m) in itertools.product(WFNS, WFNS)]
    return out


class CountingPit(pit.PitSource):
    calls = 0

    def observations_at(self, instant):
        CountingPit.calls += 1
        return super().observations_at(instant)


@pytest.mark.parametrize("fn", ["close", "open"])
@pytest.mark.parametrize("late", [False, True])
def test_fast_path_matches_slow_path_random_walk(late, fn):
    days, rows = _walk_rows(20261201, 300, late)
    chains = _chains(fn)
    # one comparison per chain: values "<i>.lhs" is chain i
    node = functools.reduce(
        lambda acc, c: Binary("and", acc, c), [parse(f"{c} > -1e300", {}) for c in chains]
    )
    srcs = pits(node, rows, CountingPit)
    assert list(srcs) == [Source(fn, "W")] and srcs[Source(fn, "W")].fast_path_ok()
    CountingPit.calls = 0
    fast = ev.evaluate(node, srcs, days, "equity")
    fast_calls = CountingPit.calls
    slow = ev.evaluate(node, srcs, days, "equity", force_slow=True)
    assert CountingPit.calls - fast_calls > 250  # slow path really recomputed per change point
    if late and fn == "close":
        assert 0 < fast_calls < 20  # only days with a late close fall back
    else:
        assert fast_calls == 0  # pure fast path
    assert fast.signal == slow.signal and fast.warmup_end == slow.warmup_end
    for i, text in enumerate(chains):
        f, s = fast.values[f"{i}.lhs"], slow.values[f"{i}.lhs"]
        assert [x is None for x in f] == [x is None for x in s], text
        assert sum(x is not None for x in f) > 200, text
        assert f == s, text  # bit-exact (None == None for NaN)


def test_fast_path_matches_slow_whole_expression():
    days, rows = _walk_rows(7, 300, True)
    text = (
        'close("W") > sma(close("W"), 20) and pct_change(open("W"), 5) > -0.1 '
        'or rank_pct(ema(close("W"), 3), 10) >= 0.5'
    )
    node = parse(text, {})
    srcs = pits(node, rows)
    fast = ev.evaluate(node, srcs, days, "equity")
    slow = ev.evaluate(node, srcs, days, "equity", force_slow=True)
    assert fast.signal == slow.signal and fast.warmup_end == slow.warmup_end
    assert fast.values.keys() == slow.values.keys()
    for k in fast.values:
        assert fast.values[k] == slow.values[k]  # exact; None == None
