import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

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
