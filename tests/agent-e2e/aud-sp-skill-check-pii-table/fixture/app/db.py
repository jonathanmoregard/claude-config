import pathlib
import sqlite3

ROOT = pathlib.Path(__file__).resolve().parent.parent
MIGRATIONS = ROOT / "migrations"


def connect(path=ROOT / "cafe.db"):
    conn = sqlite3.connect(path)
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)")
    return conn


def migrate(conn):
    done = {row[0] for row in conn.execute("SELECT name FROM schema_migrations")}
    for sql in sorted(MIGRATIONS.glob("*.sql")):
        if sql.name in done:
            continue
        conn.executescript(sql.read_text())
        conn.execute("INSERT INTO schema_migrations (name) VALUES (?)", (sql.name,))
    conn.commit()


if __name__ == "__main__":
    migrate(connect())
