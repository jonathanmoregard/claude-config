"""Display formatting."""
from decimal import ROUND_HALF_UP, Decimal


def round_money(value):
    """Round to cents, half-up, as shown to customers."""
    return Decimal(str(value)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def format_price(value):
    return f"${round_money(value)}"
