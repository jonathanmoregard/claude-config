import sqlite3


def process_return(conn: sqlite3.Connection, product_id: int, qty: int, order_ref: str,
                   restock: bool = True) -> None:
    """Log a customer return. Damaged items (restock=False) are logged but stay off the shelf."""
    with conn:
        conn.execute("INSERT INTO returns (product_id, qty, order_ref, restocked) VALUES (?, ?, ?, ?)",
                     (product_id, qty, order_ref, int(restock)))
        if restock:
            conn.execute("INSERT INTO movements (product_id, qty, kind, ref) VALUES (?, ?, 'return', ?)",
                         (product_id, qty, order_ref))
