import unittest

from shop.core.pricing import invoice_total, line_total
from shop.core.stock import available


class Pricing(unittest.TestCase):
    def test_line_total(self):
        self.assertEqual(line_total(2.5, 2), 5.0)

    def test_invoice_total(self):
        self.assertEqual(invoice_total([(2.5, 2), (1.0, 3)]), 8.0)

    def test_empty_invoice(self):
        self.assertEqual(invoice_total([]), 0)

    def test_available_never_negative(self):
        self.assertEqual(available(1, 3), 0)


if __name__ == "__main__":
    unittest.main()
