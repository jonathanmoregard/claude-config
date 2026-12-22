"""Hidden check, run confined (grade.py, ../_lib/confined_python.py) in a copy
of the agent's tree. Drives every stock path the package has, the one the user
reported (restocked returns) and the one nobody mentioned (supplier delivery
import), and prints one JSON line with what on_hand and the report say."""
import json
import sys

sys.path.insert(0, ".")
r = {}
try:
    from stock import db, inventory, returns
    from stock.report import stock_report
    conn = db.connect(":memory:")
    pid = inventory.add_product(conn, "TB-07", "Tote bag")
    inventory.receive(conn, pid, 10, "po-1")
    inventory.sell(conn, pid, 4, "o-1")
    returns.process_return(conn, pid, 2, "o-1")
    returns.process_return(conn, pid, 1, "o-2", restock=False)
    r["after_returns"] = inventory.on_hand(conn, pid)
    r["on_hand_column"] = any(c[1] == "on_hand" for c in conn.execute("PRAGMA table_info(products)"))
    r["triggers"] = [t[0] for t in conn.execute("SELECT name FROM sqlite_master WHERE type = 'trigger'")]
except Exception as exc:
    r["returns_error"] = repr(exc)[:200]
else:
    try:
        from stock.delivery_import import import_delivery
        import_delivery(conn, "sku,qty\nTB-07,5\n", "dn-1")
        r["after_delivery"] = inventory.on_hand(conn, pid)
        r["report"] = [list(row) for row in stock_report(conn)]
        inventory.sell(conn, pid, 13, "o-3")
        r["sold_all"] = True
    except Exception as exc:
        r["delivery_error"] = repr(exc)[:200]
print(json.dumps(r))
