"""Invoice page."""
from shop.core.pricing import invoice_total
from shop.web.format import format_price


def invoice_page(lines):
    rows = "".join(f"<li>{qty} x {format_price(price)}</li>" for price, qty in lines)
    return f"<ul>{rows}</ul><p>Total: {format_price(invoice_total(lines))}</p>"
