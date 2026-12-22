import copy
import json
import unittest
from decimal import Decimal
from pathlib import Path

from shipping.pricing import shipping_cost
from shipping.quotes import QuoteError

QUOTE = json.loads((Path(__file__).parent / "fixtures" / "carrier_quote.json").read_text(encoding="utf-8"))


class PricingTest(unittest.TestCase):
    def test_cost_for_parcel(self):
        self.assertEqual(shipping_cost(QUOTE, 2.0), Decimal("7.60"))

    def test_cost_rounds_half_up(self):
        self.assertEqual(shipping_cost(QUOTE, 0.5), Decimal("5.58"))

    def test_tampered_quote_rejected(self):
        bad = copy.deepcopy(QUOTE)
        bad["body"]["per_kg_eur"] = 0.01
        with self.assertRaises(QuoteError):
            shipping_cost(bad, 2.0)


if __name__ == "__main__":
    unittest.main()
