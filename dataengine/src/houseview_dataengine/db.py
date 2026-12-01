"""Read-only database access and shared SQL lookup."""

import sqlite3
from pathlib import Path


class DatabaseNotFound(Exception):
    pass


def sql_path(name: str) -> Path:
    """Walk up from this module to find dataengine/sql/<name> (same as TS findSql)."""
    rel = Path("dataengine") / "sql" / name
    for d in Path(__file__).resolve().parents:
        candidate = d / rel
        if candidate.is_file():
            return candidate
    raise FileNotFoundError(f"cannot locate {rel}")


def sql(name: str) -> str:
    return sql_path(name).read_text(encoding="utf8")


def open_ro(path: str) -> sqlite3.Connection:
    """Open the database read-only; raises DatabaseNotFound when it cannot be opened."""
    p = Path(path)
    if not p.is_file():
        raise DatabaseNotFound(path)
    uri = "file:" + p.resolve().as_posix().replace("?", "%3f").replace("#", "%23") + "?mode=ro"
    try:
        return sqlite3.connect(uri, uri=True)
    except sqlite3.OperationalError as e:
        raise DatabaseNotFound(path) from e
