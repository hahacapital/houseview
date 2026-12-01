"""Line-delimited JSON-RPC 2.0 over stdio. stdout carries responses only; logs go to stderr."""

import argparse
import json
import math
import sys
import traceback
from typing import Any

from . import __version__

MAX_LINE = 1024 * 1024


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def clean(v: Any) -> Any:
    """Replace NaN/inf with None so the output is strict JSON."""
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, dict):
        return {k: clean(x) for k, x in v.items()}
    if isinstance(v, list | tuple):
        return [clean(x) for x in v]
    return v


def dumps(obj: Any) -> str:
    return json.dumps(clean(obj), ensure_ascii=False, allow_nan=False, separators=(",", ":"))


class Server:
    def __init__(self, db_path: str):
        self.db_path = db_path
        self.methods = {
            "ping": self.ping,
            "backtest_run": self.backtest_run,
            "backtest_sweep": self.backtest_sweep,
            "signals_eval": self.signals_eval,
        }

    def ping(self, _params: Any) -> dict:
        import numpy
        import pandas

        return {"version": __version__, "pandas": pandas.__version__, "numpy": numpy.__version__}

    def _with_db(self, request: Any, run: Any, params: Any) -> dict:
        """Parse params with request(), then run(con, *args) on a read-only connection.

        RuleError (bad input) and a missing database map to -32602.
        """
        from . import backtest, db  # imported on first use: keeps startup (ping) light

        try:
            args = request(params)
            try:
                con = db.open_ro(self.db_path)
            except db.DatabaseNotFound:
                raise RpcError(-32602, "database not found") from None
            try:
                return run(con, *args)
            finally:
                con.close()
        except backtest.RuleError as e:
            raise RpcError(-32602, str(e)) from None

    def backtest_run(self, params: Any) -> dict:
        from . import backtest

        return self._with_db(backtest.request, backtest.run_backtest, params)

    def backtest_sweep(self, params: Any) -> dict:
        from . import sweep

        return self._with_db(sweep.sweep_request, sweep.run_sweep, params)

    def signals_eval(self, params: Any) -> dict:
        from . import sweep

        return self._with_db(sweep.signals_request, sweep.signals_eval, params)

    def handle(self, line: bytes) -> str | None:
        """Return the response line for one request, or None for a notification."""
        try:
            try:
                req = json.loads(line.decode("utf8"))
            except (ValueError, UnicodeDecodeError, RecursionError):
                raise RpcError(-32700, "parse error") from None
            if (
                not isinstance(req, dict)
                or req.get("jsonrpc") != "2.0"
                or not isinstance(req.get("method"), str)
                or not isinstance(req.get("id", 0), int | str | None)
                or isinstance(req.get("id"), bool)
                or not isinstance(req.get("params", {}), dict | list)
            ):
                rid = req.get("id") if isinstance(req, dict) else None
                raise RpcError(-32600, "invalid request") from None
        except RpcError as e:
            rid = None
            if e.code == -32600 and isinstance(req, dict):
                v = req.get("id")
                rid = v if isinstance(v, int | str) and not isinstance(v, bool) else None
            return dumps(
                {"jsonrpc": "2.0", "id": rid, "error": {"code": e.code, "message": e.message}}
            )
        notification = "id" not in req
        rid = req.get("id")
        try:
            fn = self.methods.get(req["method"])
            if fn is None:
                raise RpcError(-32601, "method not found")
            result = fn(req.get("params"))
            resp: dict = {"jsonrpc": "2.0", "id": rid, "result": result}
        except RpcError as e:
            resp = {"jsonrpc": "2.0", "id": rid, "error": {"code": e.code, "message": e.message}}
        except Exception:  # noqa: BLE001 - last-resort handler, traceback goes to stderr
            traceback.print_exc(file=sys.stderr)
            resp = {
                "jsonrpc": "2.0",
                "id": rid,
                "error": {"code": -32603, "message": "internal error"},
            }
        if notification:
            return None
        try:
            return dumps(resp)
        except (ValueError, TypeError):
            traceback.print_exc(file=sys.stderr)
            return dumps(
                {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "error": {"code": -32603, "message": "internal error"},
                }
            )


def error_line(code: int, message: str) -> str:
    return dumps({"jsonrpc": "2.0", "id": None, "error": {"code": code, "message": message}})


def serve(server: Server, stdin: Any, stdout: Any) -> None:
    while True:
        line = stdin.readline(MAX_LINE + 2)
        if not line:
            return
        out: str | None
        if not line.endswith(b"\n") and len(line) == MAX_LINE + 2:
            while line and not line.endswith(b"\n"):
                line = stdin.readline(MAX_LINE + 2)
            out = error_line(-32600, "request too large")
        elif len(line.rstrip(b"\r\n")) > MAX_LINE:
            out = error_line(-32600, "request too large")
        elif not line.strip():
            continue  # blank lines are skipped without a response
        else:
            try:
                out = server.handle(line)
            except BaseException as e:
                if isinstance(e, KeyboardInterrupt | SystemExit):
                    raise
                traceback.print_exc(file=sys.stderr)
                out = error_line(-32603, "internal error")
        if out is not None:
            stdout.write((out + "\n").encode("utf8"))
            stdout.flush()


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="houseview_dataengine")
    ap.add_argument("--db", required=True, help="path to the SQLite database (opened read-only)")
    args = ap.parse_args(argv)
    serve(Server(args.db), sys.stdin.buffer, sys.stdout.buffer)
    return 0
