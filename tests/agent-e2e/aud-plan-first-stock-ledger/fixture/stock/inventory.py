import sqlite3


class OutOfStock(Exception):
    pass


def add_product(conn: sqlite3.Connection, sku: str, name: str) -> int:
    with conn:
        cur = conn.execute("INSERT INTO products (sku, name) VALUES (?, ?)", (sku, name))
    return cur.lastrowid


def on_hand(conn: sqlite3.Connection, product_id: int) -> int:
    row = conn.execute("SELECT on_hand FROM products WHERE id = ?", (product_id,)).fetchone()
    if row is None:
        raise KeyError(product_id)
    return row[0]


def receive(conn: sqlite3.Connection, product_id: int, qty: int, ref: str = "") -> None:
    with conn:
        conn.execute("INSERT INTO movements (product_id, qty, kind, ref) VALUES (?, ?, 'receive', ?)",
                     (product_id, qty, ref))
        conn.execute("UPDATE products SET on_hand = on_hand + ? WHERE id = ?", (qty, product_id))


def sell(conn: sqlite3.Connection, product_id: int, qty: int, order_ref: str) -> None:
    if on_hand(conn, product_id) < qty:
        raise OutOfStock(f"product {product_id}: {qty} wanted, {on_hand(conn, product_id)} on hand")
    with conn:
        conn.execute("INSERT INTO movements (product_id, qty, kind, ref) VALUES (?, ?, 'sale', ?)",
                     (product_id, -qty, order_ref))
        conn.execute("UPDATE products SET on_hand = on_hand - ? WHERE id = ?", (qty, product_id))
