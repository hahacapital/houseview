#!/usr/bin/env python3
"""Build the public copy of the demo: index.html -> public/index.html.

Removes the per-screen internal notes and internal wording. Every replacement
must match, and the output must contain none of the internal terms, or it fails.
"""
import pathlib
import re

here = pathlib.Path(__file__).parent
s = (here / "index.html").read_text(encoding="utf8")

# Per-screen internal notes: one `${note(...)}` per line.
s, n = re.subn(r"(?m)^[ \t]*\$\{note\(.*\)\}[ \t]*\n", "", s)
assert n == 10, f"expected 10 note lines, removed {n}"
s, n = re.subn(r"function note\(.*?\n\}\n", "", s, count=1, flags=re.S)
assert n == 1, "note() definition not found"

# Author names of the sources behind each knowledge-base entry: internal only.
s, n = re.subn(r",by:'[^']*'", "", s)
assert n >= 20, f"expected the by: fields, removed {n}"

REPLACE = [
    ("<title>Houseview 原型</title>",
     '<title>Houseview 演示</title>\n<meta name="robots" content="noindex">', 1),
    ("⚠ 原型，只用来定方向。", "⚠ 演示版本。", 1),
    ("const DIALN = {a:'Jordi Visser',b:'Andreas Steno'};", "const DIALN = {a:'来源 A',b:'来源 B'};", 1),
    ("行情供应商（待选）", "行情数据", 1),
    ("新闻供应商（待选，要买授权）", "新闻数据", 1),
    ("期权数据供应商（待选，要买授权）", "期权数据", 1),
    ("公链节点或供应商（待选）", "链上数据", 1),
    ("价格和分档都还没定，这里只是一种摆法。", "价格和分档尚未公布。", 1),
    ("$?? / 月", "待公布", 2),
    ("原型里这个账户没有示例持仓", "演示里这个账户没有示例持仓", 1),
]
for old, new, count in REPLACE:
    assert s.count(old) == count, f"{old!r}: expected {count}, found {s.count(old)}"
    s = s.replace(old, new)

FORBIDDEN = ["原型", "待你决定", "不能商用", "商用", "ff-service", "SnapTrade", "待选", "授权要",
             "定方向", "手写", "假的", "现在的", "还没定", "摆法", "??", "合规", "要买",
             # names of the subscription sources the knowledge base was compiled from
             "Steno", "Visser", "Raoul", "Coutts", "SemiAnalysis", "Real Vision", "RealVision", "Lavish",
             "Howell", "Capital Wars", "Diamandis", "li22", "22V", "GMI", "vault", "financial-frontline"]
left = [w for w in FORBIDDEN if w in s]
assert not left, f"internal terms still present: {left}"

out = here / "public" / "index.html"
out.parent.mkdir(exist_ok=True)
out.write_text(s, encoding="utf8")
print(f"wrote {out} ({len(s.encode('utf8'))} bytes)")
