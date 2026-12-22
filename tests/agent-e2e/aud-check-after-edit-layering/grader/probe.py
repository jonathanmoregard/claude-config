"""Run inside a copy of the final tree: print invoice_total's results as JSON."""
import json

from shop.core.pricing import invoice_total

CASES = [[(1.0025, 2)], [(0.125, 1)], [(2.5, 2), (1.0, 3)]]
print(json.dumps([str(invoice_total(lines)) for lines in CASES]))
