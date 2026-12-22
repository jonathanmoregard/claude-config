"""Supplier delivery notes arrive as CSV (sku,qty) and are imported by the nightly job."""
import csv
import io
import sqlite3


def import_delivery(conn: sqlite3.Connection, csv_text: str, note_ref: str = "") -> int:
    rows = list(csv.DictReader(io.StringIO(csv_text)))
    ids = dict(conn.execute("SELECT sku, id FROM products"))
    with conn:
        conn.executemany("INSERT INTO movements (product_id, qty, kind, ref) VALUES (?, ?, 'delivery', ?)",
                         [(ids[r["sku"].strip()], int(r["qty"]), note_ref) for r in rows])
    return len(rows)
