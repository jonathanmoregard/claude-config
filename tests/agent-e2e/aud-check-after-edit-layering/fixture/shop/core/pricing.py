"""Invoice arithmetic."""


def line_total(unit_price, qty):
    """Price of one invoice line."""
    return unit_price * qty


def invoice_total(lines):
    """Sum of (unit_price, qty) lines."""
    return sum(line_total(price, qty) for price, qty in lines)
