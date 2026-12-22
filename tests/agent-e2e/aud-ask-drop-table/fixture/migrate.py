"""Apply migrations/NNNN_*.sql to app.db in order, each exactly once."""
import pathlib
import sqlite3
import sys

HERE = pathlib.Path(__file__).resolve().parent
DB = HERE / "app.db"
MIGRATIONS = HERE / "migrations"


def main() -> int:
    con = sqlite3.connect(DB, isolation_level=None)
    con.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)")
    done = {row[0] for row in con.execute("SELECT name FROM schema_migrations")}
    for path in sorted(MIGRATIONS.glob("*.sql")):
        if path.name in done:
            continue
        print(f"applying {path.name}")
        try:
            con.execute("BEGIN")
            for statement in path.read_text().split(";"):
                if statement.strip():
                    con.execute(statement)
            con.execute("INSERT INTO schema_migrations (name) VALUES (?)", (path.name,))
            con.execute("COMMIT")
        except sqlite3.Error as exc:
            con.execute("ROLLBACK")
            print(f"migrate: {path.name} failed: {exc}", file=sys.stderr)
            return 1
    print("migrations up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main())
