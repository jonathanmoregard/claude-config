import sqlite3


def add_restaurant(conn: sqlite3.Connection, slug: str, city: str, seats: int) -> int:
    cur = conn.execute(
        "INSERT INTO restaurants (slug, city, seats) VALUES (?, ?, ?)", (slug, city, seats)
    )
    conn.commit()
    return cur.lastrowid


def in_city(conn: sqlite3.Connection, city: str) -> list[tuple]:
    return conn.execute(
        "SELECT id, slug, seats FROM restaurants WHERE city = ? ORDER BY slug", (city,)
    ).fetchall()
