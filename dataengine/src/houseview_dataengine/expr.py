"""Hand-written recursive-descent parser for the backtest signal language.

Expressions are never executed by Python: no eval/exec/ast/compile.
Positions in errors are 0-based character offsets into the original text.
"""

import math
import re
from dataclasses import dataclass

MAX_LEN = 500
MAX_DEPTH = 64
N_MIN, N_MAX = 1, 2520

SOURCE_FNS = ("close", "open", "series")
WINDOW_FNS = ("sma", "ema", "pct_change", "rank_pct", "lag")
KEYWORDS = ("and", "or", "not")
CMP_OPS = (">", ">=", "<", "<=", "==", "!=")


class ExprError(Exception):
    def __init__(self, message: str, pos: int):
        super().__init__(f"{message} at {pos}")
        self.message = message
        self.pos = pos


@dataclass(frozen=True)
class Num:
    value: float


@dataclass(frozen=True)
class Source:
    fn: str
    arg: str


@dataclass(frozen=True)
class Window:
    fn: str
    x: "Source | Window"
    n: int


@dataclass(frozen=True)
class Unary:
    op: str
    x: "Node"


@dataclass(frozen=True)
class Binary:
    op: str
    a: "Node"
    b: "Node"


Node = Num | Source | Window | Unary | Binary


def is_boolean(node: Node) -> bool:
    if isinstance(node, Unary):
        return node.op == "not"
    if isinstance(node, Binary):
        return node.op in CMP_OPS or node.op in ("and", "or")
    return False


def sources(node: Node) -> list[Source]:
    out: list[Source] = []
    seen: set[Source] = set()

    def walk(n: Node) -> None:
        if isinstance(n, Source):
            if n not in seen:
                seen.add(n)
                out.append(n)
        elif isinstance(n, Window | Unary):
            walk(n.x)
        elif isinstance(n, Binary):
            walk(n.a)
            walk(n.b)

    walk(node)
    return out


_NUM = re.compile(r"(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
_IDENT = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_OPS = ("==", "!=", ">=", "<=", ">", "<", "+", "-", "*", "/", "(", ")", ",")


@dataclass(frozen=True)
class _Tok:
    kind: str  # num | str | ident | param | op | eof
    value: object
    pos: int
    end: int


def _tokenize(text: str) -> list[_Tok]:
    toks: list[_Tok] = []
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c in " \t\r\n":
            i += 1
            continue
        m = _NUM.match(text, i)
        if m:
            end = m.end()
            if end < n and (text[end].isalnum() or text[end] in "_."):
                raise ExprError("invalid number", i)
            value = float(m.group())
            if not math.isfinite(value):
                raise ExprError("number out of range", i)
            toks.append(_Tok("num", value, i, end))
            i = end
            continue
        m = _IDENT.match(text, i)
        if m:
            toks.append(_Tok("ident", m.group(), i, m.end()))
            i = m.end()
            continue
        if c in "'\"":
            j = text.find(c, i + 1)
            if j < 0:
                raise ExprError(f"unterminated string, expected closing {c}", i)
            toks.append(_Tok("str", text[i + 1 : j], i, j + 1))
            i = j + 1
            continue
        if c == "{":
            m = _IDENT.match(text, i + 1)
            if not m or m.end() >= n or text[m.end()] != "}":
                raise ExprError("expected '{name}' parameter placeholder", i)
            toks.append(_Tok("param", m.group(), i, m.end() + 1))
            i = m.end() + 1
            continue
        for op in _OPS:
            if text.startswith(op, i):
                toks.append(_Tok("op", op, i, i + len(op)))
                i += len(op)
                break
        else:
            raise ExprError(f"unexpected character {c!r}", i)
    toks.append(_Tok("eof", None, n, n))
    return toks


class _Parser:
    def __init__(self, text: str, params: dict[str, float]):
        self.params = params
        self.toks = _tokenize(text)
        self.i = 0
        self.depth = -1  # the top-level parse_or consumes the first level

    # -- helpers
    @property
    def tok(self) -> _Tok:
        return self.toks[self.i]

    def is_op(self, *ops: str) -> bool:
        t = self.tok
        return t.kind == "op" and t.value in ops

    def is_kw(self, kw: str) -> bool:
        t = self.tok
        return t.kind == "ident" and t.value == kw

    def expect_op(self, op: str) -> _Tok:
        t = self.tok
        if not self.is_op(op):
            raise ExprError(f"expected '{op}'", t.pos)
        self.i += 1
        return t

    def enter(self) -> None:
        self.depth += 1
        if self.depth > MAX_DEPTH:
            raise ExprError(f"expression nested too deep (max {MAX_DEPTH})", self.tok.pos)

    def leave(self) -> None:
        self.depth -= 1

    def param_value(self, t: _Tok) -> float:
        name = t.value
        if name not in self.params:
            raise ExprError(f"missing parameter '{name}'", t.pos)
        v = self.params[name]
        try:
            if isinstance(v, bool) or not isinstance(v, int | float):
                raise TypeError
            f = float(v)
            if not math.isfinite(f):
                raise ValueError
        except (TypeError, ValueError, OverflowError):
            raise ExprError(f"parameter '{name}' must be a finite number", t.pos) from None
        return f

    def check_bool(self, node: Node, pos: int, what: str) -> None:
        if not is_boolean(node):
            raise ExprError(f"{what} needs a boolean operand", pos)

    def check_num(self, node: Node, pos: int, what: str) -> None:
        if is_boolean(node):
            raise ExprError(f"{what} needs a numeric operand", pos)

    # -- grammar
    def parse_top(self) -> Node:
        node = self.parse_or()
        if self.tok.kind != "eof":
            raise ExprError("expected end of expression", self.tok.pos)
        return node

    def parse_or(self) -> Node:
        self.enter()
        node = self.parse_and()
        while self.is_kw("or"):
            op = self.tok
            self.i += 1
            self.check_bool(node, op.pos, "'or'")
            rhs = self.parse_and()
            self.check_bool(rhs, op.pos, "'or'")
            node = Binary("or", node, rhs)
        self.leave()
        return node

    def parse_and(self) -> Node:
        node = self.parse_not()
        while self.is_kw("and"):
            op = self.tok
            self.i += 1
            self.check_bool(node, op.pos, "'and'")
            rhs = self.parse_not()
            self.check_bool(rhs, op.pos, "'and'")
            node = Binary("and", node, rhs)
        return node

    def parse_not(self) -> Node:
        if self.is_kw("not"):
            op = self.tok
            self.i += 1
            self.enter()
            x = self.parse_not()
            self.leave()
            self.check_bool(x, op.pos, "'not'")
            return Unary("not", x)
        return self.parse_cmp()

    def parse_cmp(self) -> Node:
        node = self.parse_add()
        if self.is_op(*CMP_OPS):
            op = self.tok
            self.i += 1
            self.check_num(node, op.pos, f"'{op.value}'")
            rhs = self.parse_add()
            self.check_num(rhs, op.pos, f"'{op.value}'")
            node = Binary(op.value, node, rhs)
            if self.is_op(*CMP_OPS):
                raise ExprError("comparisons cannot be chained", self.tok.pos)
        return node

    def parse_add(self) -> Node:
        node = self.parse_mul()
        while self.is_op("+", "-"):
            op = self.tok
            self.i += 1
            self.check_num(node, op.pos, f"'{op.value}'")
            rhs = self.parse_mul()
            self.check_num(rhs, op.pos, f"'{op.value}'")
            node = Binary(op.value, node, rhs)
        return node

    def parse_mul(self) -> Node:
        node = self.parse_unary()
        while self.is_op("*", "/"):
            op = self.tok
            self.i += 1
            self.check_num(node, op.pos, f"'{op.value}'")
            rhs = self.parse_unary()
            self.check_num(rhs, op.pos, f"'{op.value}'")
            node = Binary(op.value, node, rhs)
        return node

    def parse_unary(self) -> Node:
        if self.is_op("-"):
            op = self.tok
            self.i += 1
            self.enter()
            x = self.parse_unary()
            self.leave()
            self.check_num(x, op.pos, "unary '-'")
            return Unary("-", x)
        return self.parse_primary()

    def parse_primary(self) -> Node:
        t = self.tok
        if t.kind == "num":
            self.i += 1
            return Num(t.value)
        if t.kind == "param":
            self.i += 1
            return Num(self.param_value(t))
        if self.is_op("("):
            self.i += 1
            node = self.parse_or()
            self.expect_op(")")
            return node
        if t.kind == "ident":
            if t.value in SOURCE_FNS:
                return self.parse_source()
            if t.value in WINDOW_FNS:
                return self.parse_window()
            if t.value in KEYWORDS:
                raise ExprError(f"expected an operand, found '{t.value}'", t.pos)
            raise ExprError(f"unknown identifier '{t.value}'", t.pos)
        raise ExprError("expected a number, function call or '('", t.pos)

    def parse_source(self) -> Source:
        fn = self.tok
        self.i += 1
        self.expect_op("(")
        s = self.tok
        if s.kind != "str":
            raise ExprError(f"expected a quoted string argument for {fn.value}()", s.pos)
        if not s.value:
            raise ExprError("empty string argument", s.pos)
        self.i += 1
        self.expect_op(")")
        return Source(fn.value, s.value)

    def parse_window(self) -> Window:
        fn = self.tok
        self.i += 1
        self.expect_op("(")
        x = self.parse_window_arg()
        self.expect_op(",")
        n = self.parse_n()
        self.expect_op(")")
        return Window(fn.value, x, n)

    def parse_window_arg(self) -> "Source | Window":
        t = self.tok
        if t.kind == "ident" and t.value in SOURCE_FNS:
            return self.parse_source()
        if t.kind == "ident" and t.value in WINDOW_FNS:
            self.enter()
            w = self.parse_window()
            self.leave()
            return w
        raise ExprError(
            "expected close(...), open(...), series(...) or a window function as the first argument",
            t.pos,
        )

    def parse_n(self) -> int:
        t = self.tok
        if t.kind == "num":
            v = t.value
        elif t.kind == "param":
            v = self.param_value(t)
        else:
            raise ExprError("expected an integer literal or {param} for the window size", t.pos)
        if v != int(v):
            raise ExprError("window size must be an integer", t.pos)
        if not N_MIN <= v <= N_MAX:
            raise ExprError(f"window size must be between {N_MIN} and {N_MAX}", t.pos)
        self.i += 1
        return int(v)


def param_names(text: str) -> list[str]:
    """Names of the {name} placeholders in text, in order of first use; raises ExprError."""
    out: list[str] = []
    for t in _tokenize(text):
        if t.kind == "param" and t.value not in out:
            out.append(str(t.value))
    return out


def parse(text: str, params: dict[str, float]) -> Node:
    if len(text) > MAX_LEN:
        raise ExprError(f"expression longer than {MAX_LEN} characters", MAX_LEN)
    return _Parser(text, params).parse_top()
