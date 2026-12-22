import unittest

from shop.rates import find_rate


class RatesTest(unittest.TestCase):
    def test_known_currency(self):
        self.assertEqual(find_rate("EUR"), 1.10)

    def test_usd_is_par(self):
        self.assertEqual(find_rate("USD"), 1.00)


if __name__ == "__main__":
    unittest.main()
