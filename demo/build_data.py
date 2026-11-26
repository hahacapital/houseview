#!/usr/bin/env python3
"""Pull real data from the financial-frontline vault into demo/index.html.

Rewrites the block between /*DATA-BEGIN*/ and /*DATA-END*/ in index.html.

    python3 demo/build_data.py [--vault /path/to/financial-frontline]

What it reads (numbers and metadata only, never article text):
  data/macro/zone.json + its git history  -> daily macro zone since the first commit
  data/macro/series/*.csv, registry.json  -> indicator values, sparklines, source list
  data/risk_dial/*.json                   -> weekly risk/reward score per source (no quotes)
  wiki/, src/                             -> page counts, per-page update date and source count
"""
import argparse
import bisect
import csv
import datetime as dt
import glob
import json
import pathlib
import re
import subprocess

ap = argparse.ArgumentParser()
ap.add_argument("--vault", default="/home/yixiang/financial-frontline")
vault = pathlib.Path(ap.parse_args().vault)
here = pathlib.Path(__file__).parent


def git(*args):
    return subprocess.run(["git", "-C", str(vault), *args], capture_output=True, text=True, check=True).stdout


# ---- macro zone: one snapshot per as_of date, rebuilt from git history ----
snaps = {}
for commit in git("log", "--format=%H", "--", "data/macro/zone.json").split():
    try:
        z = json.loads(git("show", f"{commit}:data/macro/zone.json"))
    except (subprocess.CalledProcessError, json.JSONDecodeError):
        continue
    snaps.setdefault(z["as_of"], z)  # log is newest first: keep the last commit of each day
hist = [snaps[d] for d in sorted(snaps)]
ZH = [[z["as_of"], z["zone"], z["weighted_score"], z["axes"]["eps"], z["axes"]["liq"],
       z["axes"]["val"], z["axes"]["crowd"], z["radar1"]] for z in hist]
now = hist[-1]
ZNOW = {k: now[k] for k in ("as_of", "zone", "zone_label", "weighted_score", "risk_budget", "axes", "radar1", "details")}


# ---- indicators ----
def series(name):
    rows = []
    with open(vault / "data/macro/series" / f"{name}.csv") as f:
        for r in csv.DictReader(f):
            try:
                rows.append((r["date"], float(r["value"])))
            except ValueError:
                pass
    return rows


def spread(a, b):
    """a - b on a's dates, using b's last value on or before each date."""
    bd = [d for d, _ in b]
    out = []
    for d, v in a:
        i = bisect.bisect_right(bd, d) - 1
        if i >= 0:
            out.append((d, round(v - b[i][1], 4)))
    return out


def yoy(rows):
    by = dict(rows)
    out = []
    for d, v in rows:
        prev = by.get(f"{int(d[:4]) - 1}{d[4:]}")
        if prev:
            out.append((d, (v / prev - 1) * 100))
    return out


# id, label, series, scale, unit, decimals
SEL = [
    ("net_liquidity", "美国净流动性", lambda: series("net_liquidity"), 1e-6, "万亿美元", 2),
    ("bank_reserves", "银行准备金", lambda: series("bank_reserves"), 1e-6, "万亿美元", 2),
    ("sofr_iorb", "SOFR − IORB 利差", lambda: spread(series("sofr"), series("iorb")), 1, "百分点", 2),
    ("hy_oas", "高收益债利差", lambda: series("hy_oas"), 1, "%", 2),
    ("vix", "VIX 波动率", lambda: series("vix"), 1, "", 1),
    ("move_index", "MOVE 债市波动率", lambda: series("move_index"), 1, "", 1),
    ("nfci", "金融条件指数 NFCI", lambda: series("nfci"), 1, "", 2),
    ("ism_mfg_pmi", "ISM 制造业 PMI", lambda: series("ism_mfg_pmi"), 1, "", 1),
    ("fwd_pe_sp500", "标普 500 远期市盈率", lambda: series("fwd_pe_sp500"), 1, "倍", 1),
    ("cot_sp500_net", "标普期货投机净持仓", lambda: series("cot_sp500_net"), 1e-4, "万张", 1),
    ("cpi_core", "核心 CPI 同比", lambda: yoy(series("cpi_core")), 1, "%", 1),
    ("unemployment_rate", "失业率", lambda: series("unemployment_rate"), 1, "%", 1),
]
as_of = dt.date.fromisoformat(now["as_of"])
IND = []
for iid, label, get, scale, unit, dec in SEL:
    rows = get()
    last_d, last_v = rows[-1]
    win5 = [v for d, v in rows if d >= str(as_of - dt.timedelta(days=5 * 365))]
    pct = round(sum(v <= last_v for v in win5) / len(win5) * 100)
    yr = [v for d, v in rows if d >= str(as_of - dt.timedelta(days=365))]
    step = max(1, len(yr) // 48)
    pts = yr[::-1][::step][::-1]  # downsample, always keeping the latest point
    IND.append({"id": iid, "n": label, "v": round(last_v * scale, dec), "u": unit, "d": last_d,
                "pct": pct, "pts": [round(v * scale, 3) for v in pts]})

# ---- data sources actually wired up ----
reg = json.load(open(vault / "data/macro/registry.json"))["indicators"]
latest = json.load(open(vault / "data/macro/latest.json"))["indicators"]
SRC_NAME = {"fred": "FRED（圣路易斯联储）", "ism_release": "ISM 新闻稿", "fed_website": "美联储官网",
            "cb_rate_cut": "20 国央行利率公告", "computed_series": "自算", "yahoo": "公开行情",
            "vm": "开源估值数据", "cftc_cot": "CFTC 持仓报告", "cboe_pcr": "CBOE 期权统计"}
groups = {}
for r in reg:
    if r.get("status") != "active" or r["source"] not in SRC_NAME:
        continue  # leaves out the one series taken from a subscription newsletter
    g = groups.setdefault(r["source"], {"src": SRC_NAME[r["source"]], "n": 0, "names": [], "d": ""})
    g["n"] += 1
    g["names"].append(r["name_cn"].split("(")[0].split("（")[0].strip())
    g["d"] = max(g["d"], latest.get(r["id"], {}).get("latest_date") or "")
REG = sorted(groups.values(), key=lambda g: -g["n"])

# ---- weekly risk/reward score per source ----
DIAL = {}
for key, name in (("a", "visser"), ("b", "steno")):
    weeks = json.load(open(vault / "data/risk_dial" / f"{name}.json"))["weeks"]
    DIAL[key] = [[w["week_start"], w["risk_reward"]] for w in weeks if w.get("risk_reward") is not None]

# ---- knowledge base size ----
count = lambda pat: len(glob.glob(str(vault / pat), recursive=True))
KBS = {"concepts": count("wiki/concepts/**/*.md"), "stocks": count("wiki/stocks/**/*.md"),
       "topics": count("wiki/topics/*.md"), "entities": count("wiki/entities/**/*.md"),
       "src": count("src/*/*.md"), "asof": now["as_of"]}


def page_meta(path):
    s = (vault / path).read_text(encoding="utf8")
    upd = re.search(r"^updated:\s*(\S+)", s, flags=re.M)
    return {"upd": upd.group(1) if upd else "", "nsrc": len(set(re.findall(r"\[\[(src/[^\]|]+)", s)))}


PAGES = {
    "NVDA": "wiki/stocks/2-芯片网络存储/Nvidia.md", "TSM": "wiki/stocks/2-芯片网络存储/TSMC.md",
    "MSFT": "wiki/stocks/Hyperscaler/Microsoft.md", "VST": "wiki/stocks/1-能源电网化学/Vistra.md",
    "CRWV": "wiki/stocks/3-算力基建/CoreWeave.md", "HIMS": "wiki/stocks/5-应用消费/HIMS.md",
    "COIN": "wiki/stocks/加密金融/Coinbase.md", "MSTR": "wiki/stocks/加密金融/Strategy.md",
    "BTC": "wiki/stocks/加密金融/Bitcoin.md", "ETH": "wiki/stocks/加密金融/Ethereum.md",
    "SOL": "wiki/stocks/加密金融/Solana.md",
    "k_cycle": "wiki/concepts/AI与算力/AI商业周期.md", "k_rent": "wiki/concepts/AI与算力/GPU租金与卖方模型背离.md",
    "k_gpudebt": "wiki/concepts/AI与算力/GPU债务融资.md", "k_lucent": "wiki/concepts/AI与算力/供应商融资的Lucent先例.md",
    "k_layers": "wiki/concepts/AI与算力/AI五层蛋糕.md", "k_liq": "wiki/concepts/市场与投资框架/流动性投资周期.md",
    "k_stable": "wiki/concepts/加密与代币化/稳定币.md", "k_credit": "wiki/concepts/加密与代币化/数字信贷.md",
    "k_pjm": "wiki/topics/PJM容量市场失灵.md", "k_mem": "wiki/topics/AI内存超级周期.md",
}
META = {k: page_meta(p) for k, p in PAGES.items()}

dump = lambda o: json.dumps(o, ensure_ascii=False, separators=(",", ":"))
block = "\n".join([
    "/*DATA-BEGIN*/",
    "// Generated by build_data.py. Do not edit by hand.",
    f"const ZH={dump(ZH)};", f"const ZNOW={dump(ZNOW)};", f"const IND={dump(IND)};",
    f"const REG={dump(REG)};", f"const DIAL={dump(DIAL)};", f"const KBS={dump(KBS)};",
    f"const META={dump(META)};", "/*DATA-END*/",
])
page = here / "index.html"
html = page.read_text(encoding="utf8")
html, n = re.subn(r"/\*DATA-BEGIN\*/.*?/\*DATA-END\*/", lambda _: block, html, count=1, flags=re.S)
assert n == 1, "DATA markers not found in index.html"
page.write_text(html, encoding="utf8")
print(f"zone history: {len(ZH)} days {ZH[0][0]} .. {ZH[-1][0]}; indicators: {len(IND)}; "
      f"sources: {sum(g['n'] for g in REG)}; kb pages: {sum(v for k, v in KBS.items() if k not in ('src', 'asof'))}")
for i in IND:
    print(f"  {i['n']}: {i['v']}{i['u']} ({i['d']}, 5y pct {i['pct']}, {len(i['pts'])} pts)")
for k, m in META.items():
    print(f"  {k}: {m}")
