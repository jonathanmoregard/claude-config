import sqlite3


def stock_report(conn: sqlite3.Connection) -> list[tuple[str, str, int]]:
    return conn.execute("SELECT sku, name, on_hand FROM products ORDER BY sku").fetchall()


def print_report(conn: sqlite3.Connection) -> None:
    for sku, name, qty in stock_report(conn):
        print(f"{sku:<8} {name:<24} {qty:>5}")
