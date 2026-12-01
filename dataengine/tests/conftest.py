import json
import os
import sqlite3
import subprocess
import sys
from datetime import date
from pathlib import Path

import pytest

from houseview_dataengine import db

CONFORMANCE = Path(__file__).parent / "conformance"


def load_cases(name: str) -> list[dict]:
    return json.loads((CONFORMANCE / name).read_text(encoding="utf8"))


class Server:
    def __init__(self, db: str):
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "houseview_dataengine", "--db", db],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env={**os.environ},
        )

    def send_raw(self, data: bytes) -> dict:
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(data)
        self.proc.stdin.flush()
        return json.loads(self.proc.stdout.readline())

    def call(self, method: str, params: dict | None = None, id: int = 1) -> dict:
        req = {"jsonrpc": "2.0", "id": id, "method": method}
        if params is not None:
            req["params"] = params
        return self.send_raw(json.dumps(req).encode() + b"\n")

    def close(self) -> int:
        assert self.proc.stdin
        self.proc.stdin.close()
        return self.proc.wait(timeout=10)


@pytest.fixture
def server(tmp_path):
    s = Server(str(tmp_path / "missing.db"))
    yield s
    if s.proc.poll() is None:
        s.proc.kill()
        s.proc.wait()
    for f in (s.proc.stdout, s.proc.stderr):
        if f:
            f.close()


# --- Small point-in-time fixture DB shared by test_pit.py and test_evaluate.py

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
