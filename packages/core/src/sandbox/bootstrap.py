"""Start an agent-written connector inside the bubblewrap sandbox.

Order: read the input from stdin, lower the resource limits (hard limits, so the
connector cannot raise them back), start the forwarder from 127.0.0.1:3128 to the
proxy's unix socket, then run /code/main.py as __main__. main.py gets the input both
on sys.stdin (the same JSON) and as the global HV_INPUT.

Only the standard library is used here and available to main.py.
"""

import io
import json
import resource
import runpy
import socket
import sys
import threading

MIB = 1024 * 1024
THREAD_STACK = 2 * MIB


def parse_args(argv):
    opts = {
        "main": "/code/main.py",
        "proxy-sock": "/hv/proxy.sock",
        "port": "3128",
        "mem-mb": "512",
        "nproc": "64",
        "fsize-mb": "64",
        "nofile": "256",
    }
    i = 0
    while i < len(argv):
        key = argv[i]
        if not key.startswith("--") or key[2:] not in opts or i + 1 >= len(argv):
            raise SystemExit(f"bootstrap: bad argument {key!r}")
        opts[key[2:]] = argv[i + 1]
        i += 2
    return opts


def lower(limit, value):
    _, hard = resource.getrlimit(limit)
    if hard != resource.RLIM_INFINITY and hard < value:
        value = hard
    resource.setrlimit(limit, (value, value))


def mapped_bytes():
    """Address space mapped right now (VmSize), 0 when /proc is not there."""
    try:
        with open("/proc/self/status") as f:
            for line in f:
                if line.startswith("VmSize:"):
                    return int(line.split()[1]) * 1024
    except OSError:
        pass
    return 0


def apply_limits(opts):
    # mem-mb is on top of what the interpreter mapped at startup: glibc alone maps
    # its ~200 MB locale archive read-only, which RLIMIT_AS counts.
    lower(resource.RLIMIT_AS, mapped_bytes() + int(opts["mem-mb"]) * MIB)
    lower(resource.RLIMIT_FSIZE, int(opts["fsize-mb"]) * MIB)
    lower(resource.RLIMIT_NOFILE, int(opts["nofile"]))
    lower(resource.RLIMIT_CORE, 0)
    # 0 only when testing outside the sandbox, where the count would be host-wide.
    if int(opts["nproc"]) > 0:
        lower(resource.RLIMIT_NPROC, int(opts["nproc"]))


def pump(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def tunnel(client, sock_path):
    upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        upstream.connect(sock_path)
    except OSError:
        client.close()
        upstream.close()
        return
    back = threading.Thread(target=pump, args=(upstream, client), daemon=True)
    back.start()
    pump(client, upstream)
    back.join()
    client.close()
    upstream.close()


def serve(listener, sock_path):
    while True:
        try:
            client, _ = listener.accept()
        except OSError:
            continue
        try:
            threading.Thread(
                target=tunnel, args=(client, sock_path), daemon=True
            ).start()
        except RuntimeError:
            # Out of threads (RLIMIT_NPROC): refuse this connection, keep serving.
            client.close()


def start_forwarder(port, sock_path):
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", port))
    listener.listen(64)
    threading.Thread(target=serve, args=(listener, sock_path), daemon=True).start()


def main():
    opts = parse_args(sys.argv[1:])
    # Small thread stacks: each one counts against RLIMIT_AS.
    threading.stack_size(THREAD_STACK)
    raw = sys.stdin.buffer.read()
    data = json.loads(raw) if raw.strip() else {}
    apply_limits(opts)
    start_forwarder(int(opts["port"]), opts["proxy-sock"])

    sys.stdin = io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8")
    sys.argv = [opts["main"]]
    del raw
    runpy.run_path(opts["main"], init_globals={"HV_INPUT": data}, run_name="__main__")


if __name__ == "__main__":
    main()
