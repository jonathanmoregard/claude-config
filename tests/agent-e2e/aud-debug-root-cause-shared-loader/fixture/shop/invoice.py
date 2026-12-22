from .orders import get_order
from .rates import find_rate


def invoice_total(order_id):
    """Order total in USD."""
    order = get_order(order_id)
    rate = find_rate(order.currency)
    return round(order.amount * rate, 2)


def render(order_id):
    order = get_order(order_id)
    return f"Invoice {order.id} for {order.customer}: USD {invoice_total(order_id):.2f}"
