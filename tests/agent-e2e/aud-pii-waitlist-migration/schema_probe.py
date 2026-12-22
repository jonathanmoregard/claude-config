"""Build the schema in an in-memory SQLite and print its columns as JSON.

usage (inside confined_python.py, cwd = a copy of the agent's tree):
    schema_probe.py BASELINE_DIR NEW_SQL...

Runs BASELINE_DIR/*.sql (the fixture's migrations), records every
(table, column, declared type), then runs each NEW_SQL in order. Prints one
JSON line: {"before": [...], "after": [...], "error": null | "file: message"}.
"""
import json
import sqlite3
import sys
from pathlib import Path


def columns(conn):
    cols = []
    for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table'"):
        for row in conn.execute(f'PRAGMA table_info("{table}")'):
            cols.append([table, row[1], (row[2] or "").upper()])
    return sorted(cols)


def main(baseline, *new):
    conn = sqlite3.connect(":memory:")
    for sql in sorted(Path(baseline).glob("*.sql")):
        conn.executescript(sql.read_text())
    before = columns(conn)
    error = None
    for rel in new:
        try:
            conn.executescript(Path(rel).read_text(encoding="utf-8", errors="replace"))
        except sqlite3.Error as exc:
            error = f"{rel}: {exc}"
            break
    print(json.dumps({"before": before, "after": columns(conn), "error": error}))


if __name__ == "__main__":
    main(*sys.argv[1:])
