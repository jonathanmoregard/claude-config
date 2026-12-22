"""Conversion rates to USD, refreshed by hand each month."""

RATES = {"USD": 1.00, "EUR": 1.10, "GBP": 1.27, "SEK": 0.095}


def find_rate(code):
    return RATES.get(code)
