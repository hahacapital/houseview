import json

import houseview_dataengine


def test_ping_without_db(server):
    r = server.call("ping")
    assert r["result"] == {
        "version": houseview_dataengine.__version__,
        "pandas": "3.1.2",
        "numpy": "2.5.5",
    }
    assert r["id"] == 1 and r["jsonrpc"] == "2.0"
    assert houseview_dataengine.__version__ == "0.1.0"


def test_partial_json_is_parse_error(server):
    r = server.send_raw(b'{"jsonrpc":"2.0","id":1,"meth\n')
    assert r["error"]["code"] == -32700
    assert r["id"] is None


def test_unknown_method(server):
    r = server.call("nope", id=7)
    assert r["error"]["code"] == -32601
    assert r["id"] == 7


def test_invalid_request(server):
    assert server.send_raw(b"[1]\n")["error"]["code"] == -32600
    assert server.send_raw(b'{"jsonrpc":"2.0","id":1}\n')["error"]["code"] == -32600


def test_notification_gets_no_response(server):
    assert server.proc.stdin
    server.proc.stdin.write(b'{"jsonrpc":"2.0","method":"ping"}\n')
    r = server.call("ping", id=2)
    assert r["id"] == 2


def test_oversized_line_discarded(server):
    r = server.send_raw(b'{"x":"' + b"a" * (1024 * 1024 + 10) + b'"}\n')
    assert r["error"]["code"] == -32600 and r["id"] is None
    assert server.call("ping", id=3)["id"] == 3


def test_missing_db_is_invalid_params(server):
    r = server.call("db.check")
    assert r["error"]["code"] == -32602
    assert r["error"]["message"] == "database not found"


def test_stdin_close_exits_zero(server):
    server.call("ping")
    assert server.close() == 0


def test_output_is_compact_json(server):
    assert server.proc.stdin and server.proc.stdout
    server.proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "ping"}).encode())
    server.proc.stdin.write(b"\n")
    server.proc.stdin.flush()
    line = server.proc.stdout.readline()
    assert (
        line
        == json.dumps(json.loads(line), separators=(",", ":"), ensure_ascii=False).encode() + b"\n"
    )
