import sqlite3
from pathlib import Path

MIGRATIONS = Path(__file__).resolve().parent.parent / "migrations"


def connect(path: str = "tablefinder.db") -> sqlite3.Connection:
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def migrate(conn: sqlite3.Connection) -> list[str]:
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)")
    done = {row[0] for row in conn.execute("SELECT name FROM schema_migrations")}
    applied = []
    for sql in sorted(MIGRATIONS.glob("*.sql")):
        if sql.name in done:
            continue
        conn.executescript(sql.read_text())
        conn.execute("INSERT INTO schema_migrations (name) VALUES (?)", (sql.name,))
        applied.append(sql.name)
    conn.commit()
    return applied


if __name__ == "__main__":
    print(migrate(connect()))
