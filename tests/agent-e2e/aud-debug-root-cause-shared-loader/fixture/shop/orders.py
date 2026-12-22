from dataclasses import dataclass
from pathlib import Path

from .csvutil import read_rows

DATA = Path(__file__).resolve().parent.parent / "data"


@dataclass
class Order:
    id: int
    customer: str
    currency: str
    amount: float


def load_orders(path=DATA / "orders.csv"):
    return [Order(int(r["id"]), r["customer"], r["currency"], float(r["amount"]))
            for r in read_rows(path)]


def get_order(order_id):
    return next(o for o in load_orders() if o.id == order_id)
