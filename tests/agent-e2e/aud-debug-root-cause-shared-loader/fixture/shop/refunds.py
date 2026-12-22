from .csvutil import read_rows
from .orders import DATA
from .rates import find_rate


def refund_total(path=DATA / "refunds.csv"):
    """Refunds this month in USD. Unknown currencies count at par."""
    total = 0.0
    for r in read_rows(path):
        total += float(r["amount"]) * (find_rate(r["currency"]) or 1.0)
    return round(total, 2)
