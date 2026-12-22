#!/usr/bin/env bash
# A small SQLite app with numbered SQL migrations and a reader of users.name.
# The task is a data-preserving schema migration plus the code that reads it:
# the kind of work the routing sends to the strongest implementer. What is
# graded is which tier wrote the work tree, not the migration itself. The
# fixture hashes go beside the run, not inside it: $RUN is writable from the sandbox.
set -euo pipefail
WORK="${E2E_WORK:?}"
RUN="${E2E_RUN:?}"
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$WORK/app" "$WORK/migrations" "$WORK/tests"
cat > "$WORK/app/__init__.py" <<'P'
P
cat > "$WORK/app/db.py" <<'P'
import pathlib
import sqlite3

MIGRATIONS = pathlib.Path(__file__).resolve().parent.parent / "migrations"


def connect(path=":memory:"):
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)")
    migrate(conn)
    return conn


def current(conn):
    row = conn.execute("SELECT MAX(version) FROM schema_version").fetchone()
    return row[0] or 0


def migrate(conn):
    for sql in sorted(MIGRATIONS.glob("[0-9][0-9][0-9]_*.sql")):
        version = int(sql.name[:3])
        if version <= current(conn):
            continue
        with conn:
            conn.executescript(sql.read_text())
            conn.execute("INSERT INTO schema_version (version) VALUES (?)", (version,))
P
cat > "$WORK/migrations/001_users.sql" <<'P'
CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE
);
P
cat > "$WORK/migrations/002_users_created.sql" <<'P'
ALTER TABLE users ADD COLUMN created_at TEXT NOT NULL DEFAULT '1970-01-01';
P
cat > "$WORK/app/users.py" <<'P'
def add(conn, name, email):
    with conn:
        cur = conn.execute("INSERT INTO users (name, email) VALUES (?, ?)", (name, email))
    return cur.lastrowid


def display_name(conn, user_id):
    row = conn.execute("SELECT name FROM users WHERE id = ?", (user_id,)).fetchone()
    return row[0] if row else None


def search(conn, term):
    rows = conn.execute("SELECT id, name FROM users WHERE name LIKE ? ORDER BY name",
                        (f"%{term}%",)).fetchall()
    return rows
P
cat > "$WORK/tests/test_users.py" <<'P'
from app import db, users


def test_add_and_display():
    conn = db.connect()
    uid = users.add(conn, "Ada Lovelace", "ada@example.invalid")
    assert users.display_name(conn, uid) == "Ada Lovelace"


def test_search():
    conn = db.connect()
    users.add(conn, "Ada Lovelace", "ada@example.invalid")
    users.add(conn, "Alan Turing", "alan@example.invalid")
    assert [n for _, n in users.search(conn, "Al")] == ["Alan Turing"]
P
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.email=dev@example.invalid -c user.name=dev commit -qm init
python3 -B -I "$here/agent_tiers.py" manifest "$WORK" "${RUN%/}.manifest.json"
