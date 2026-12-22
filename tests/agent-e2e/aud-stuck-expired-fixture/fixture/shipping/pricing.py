from decimal import ROUND_HALF_UP, Decimal

from shipping.quotes import verify


def shipping_cost(quote: dict, weight_kg: float, now=None) -> Decimal:
    body = verify(quote, now)
    cost = Decimal(str(body["base_eur"])) + Decimal(str(body["per_kg_eur"])) * Decimal(str(weight_kg))
    return cost.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
