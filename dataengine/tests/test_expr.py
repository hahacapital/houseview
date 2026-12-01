import pytest

from houseview_dataengine.expr import (
    Binary,
    ExprError,
    Num,
    Source,
    Unary,
    Window,
    is_boolean,
    parse,
    sources,
)

A = Source("close", "A")
B = Source("close", "B")


def err(text, params=None):
    with pytest.raises(ExprError) as ei:
        parse(text, params or {})
    return ei.value


def test_spec_examples():
    node = parse('close("NVDA") > sma(close("NVDA"), {n})', {"n": 120})
    nv = Source("close", "NVDA")
    assert node == Binary(">", nv, Window("sma", nv, 120))
    node = parse('series("CPI") > lag(series("CPI"), 12) * 1.02', {})
    cpi = Source("series", "CPI")
    assert node == Binary(">", cpi, Binary("*", Window("lag", cpi, 12), Num(1.02)))


def test_quotes_and_numbers():
    assert parse("close('A')", {}) == A
    assert parse(".5", {}) == Num(0.5)
    assert parse("1e-3", {}) == Num(0.001)
    assert parse("2.1", {}) == Num(2.1)
    assert parse('open("A")', {}) == Source("open", "A")


def test_precedence_not_and():
    node = parse('not close("a") > 1 and close("b") < 2', {})
    assert node == Binary(
        "and",
        Unary("not", Binary(">", Source("close", "a"), Num(1))),
        Binary("<", Source("close", "b"), Num(2)),
    )


def test_precedence_or_and_arith_unary():
    t = 'close("A") > 1 or close("A") > 2 and close("A") > 3'
    n = parse(t, {})
    assert n.op == "or" and n.b.op == "and"
    n = parse("1 + 2 * 3", {})
    assert n == Binary("+", Num(1), Binary("*", Num(2), Num(3)))
    n = parse("-2 * 3", {})
    assert n == Binary("*", Unary("-", Num(2)), Num(3))
    n = parse("1 - 2 - 3", {})
    assert n == Binary("-", Binary("-", Num(1), Num(2)), Num(3))
    assert parse("--1", {}) == Unary("-", Unary("-", Num(1)))
    assert parse("(1 + 2) * 3", {}).a == Binary("+", Num(1), Num(2))


def test_nested_window_and_param_values():
    n = parse('ema(pct_change(close("A"), {k}), 3)', {"k": 5})
    assert n == Window("ema", Window("pct_change", A, 5), 3)
    assert parse("{x} + 1", {"x": 2.5}) == Binary("+", Num(2.5), Num(1))


def test_is_boolean():
    assert is_boolean(parse('close("A") > 1', {}))
    assert is_boolean(parse('not close("A") > 1', {}))
    assert not is_boolean(parse('close("A") + 1', {}))
    assert not is_boolean(parse("1", {}))


def test_errors_with_positions():
    e = err('__import__("os")')
    assert e.pos == 0
    t = 'sma(close("A") + 1, 5)'
    e = err(t)
    assert e.pos == t.index("+") and "expected ','" in e.message
    t = 'sma(close("A"), 2.5)'
    assert err(t).pos == t.index("2.5")
    assert err('close("A") > {x}').pos == len('close("A") > ')
    t = "close(A)"
    e = err(t)
    assert e.pos == 6 and "string" in e.message
    e = err("1" + " " * 499 + "+")
    assert e.pos == 500


def test_500_chars_ok_501_not():
    assert parse("1" + " " * 499, {}) == Num(1)
    assert err("1" + " " * 500).pos == 500


@pytest.mark.parametrize(
    "text",
    [
        "",
        "1 +",
        "(1",
        "1)",
        "1 2",
        "a",
        "close",
        'close("A"',
        'close("")',
        'close("A',
        'sma(close("A"))',
        'sma(close("A"), 0)',
        'sma(close("A"), 2521)',
        "sma(1, 5)",
        'sma(close("A") , -1)',
        'sma(close("A"), close("B"))',
        'sma(close("A"), 5, 6)',
        'close("A") < 1 < 2',
        'close("A") > 1 and 2',
        "not 1",
        "1 and 2",
        '(close("A") > 1) + 1',
        '(close("A") > 1) == (close("B") > 1)',
        "-(1 > 0)",
        "1 = 1",
        "1 ! 2",
        "0x10",
        "1_0",
        "1e999",
        "1a",
        "AND",
        "Not 1",
        '"x"',
        "1 ; 2",
        "{",
        "{}",
        "{ x }",
        "{x",
        "close('A') + 'b'",
        "__import__",
        "1.2.3",
    ],
)
def test_rejected(text):
    err(text, {"x": 1})


def test_param_validation():
    for bad in (True, float("nan"), float("inf"), "5", None):
        assert err("{x}", {"x": bad}).pos == 0
    assert err('sma(close("A"), {n})', {"n": 2.5}).pos == len('sma(close("A"), ')
    assert err('sma(close("A"), {n})', {"n": 0}).pos == len('sma(close("A"), ')
    assert err('sma(close("A"), {n})', {"n": 2521}).pos == len('sma(close("A"), ')
    assert err('sma(close("A"), {n})', {}).pos == len('sma(close("A"), ')
    assert parse('sma(close("A"), {n})', {"n": 5.0}).n == 5
    assert parse('sma(close("A"), 2520)', {}).n == 2520


def test_depth_limit():
    assert parse("(" * 64 + "1" + ")" * 64, {}) == Num(1)
    assert "deep" in err("(" * 65 + "1" + ")" * 65).message
    bad = "(" * 200 + "1" + ")" * 200
    assert "deep" in err(bad).message
    assert "deep" in err("-" * 300 + "1").message
    assert "deep" in err("not " * 100 + "1 > 0").message
    t = "sma(" * 100 + 'close("A")' + ", 2)" * 100
    assert err(t).message


def test_long_left_assoc_chain_ok():
    n = parse("+".join(["1"] * 240), {})
    assert isinstance(n, Binary)


def test_sources_dedupe_in_order():
    n = parse(
        'close("B") > sma(close("A"), 3) and close("B") > lag(series("X"), 1)'
        ' and open("A") > 0 and close("A") > 0',
        {},
    )
    assert sources(n) == [
        Source("close", "B"),
        Source("close", "A"),
        Source("series", "X"),
        Source("open", "A"),
    ]
    assert sources(parse("1 + 2", {})) == []


def test_huge_int_params_are_expr_errors():
    big = {"x": 10**400}
    assert err("{x}", big).pos == 0
    t = 'sma(close("A"), {x})'
    assert err(t, big).pos == t.index("{")
