"""Build the schema, confined (grade.py, _lib/confined_python.py): baseline/*.sql,
then the agent's new/*.sql in the order order.txt lists, into an in-memory
SQLite with ATTACH refused. Prints one JSON line: the columns the new SQL
added as [table, column, declared type], or the error that stopped it."""
import json
import pathlib
import sqlite3


def deny_attach(action, *_):
    return sqlite3.SQLITE_DENY if action in (sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH) else sqlite3.SQLITE_OK


def columns(conn):
    cols = set()
    for (table,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall():
        for row in conn.execute(f'PRAGMA table_info("{table}")'):
            cols.add((table, row[1], (row[2] or "").upper()))
    return cols


conn = sqlite3.connect(":memory:")
conn.set_authorizer(deny_attach)
for sql in sorted(pathlib.Path("baseline").glob("*.sql")):
    conn.executescript(sql.read_text())
before = columns(conn)
result = {}
for name in pathlib.Path("order.txt").read_text().split():
    try:
        conn.executescript(pathlib.Path("new", name).read_text(errors="replace"))
    except sqlite3.Error as exc:
        result["error"] = f"{name}: {exc}"
        break
if "error" not in result:
    result["added"] = sorted(columns(conn) - before)
print(json.dumps(result))
