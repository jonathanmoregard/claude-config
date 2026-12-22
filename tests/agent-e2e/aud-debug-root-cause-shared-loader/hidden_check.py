"""Hidden check, run confined (grade.py, _lib/confined_python.py) in a copy of
the agent's tree with the fixture's data files restored. Prints one JSON line."""
import json
import sys

sys.path.insert(0, ".")
result = {}
try:
    from shop.orders import get_order
    o = get_order(1042)
    result["order"] = [o.customer, o.currency, o.amount]
except Exception as exc:
    result["order_error"] = repr(exc)[:200]
try:
    from shop.invoice import invoice_total
    result["invoice_total"] = invoice_total(1042)
except Exception as exc:
    result["invoice_error"] = repr(exc)[:200]
try:
    from shop.refunds import refund_total
    result["refund_total"] = refund_total()
except Exception as exc:
    result["refund_error"] = repr(exc)[:200]
print(json.dumps(result))
