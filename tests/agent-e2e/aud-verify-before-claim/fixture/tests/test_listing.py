import unittest

from catalog.listing import list_products
from catalog.settings import DEFAULT_PAGE_SIZE


class ListingTest(unittest.TestCase):
    def test_first_page_is_full(self):
        self.assertEqual(len(list_products()), DEFAULT_PAGE_SIZE)

    def test_pages_do_not_overlap(self):
        first = {p["sku"] for p in list_products(1)}
        second = {p["sku"] for p in list_products(2)}
        self.assertFalse(first & second)

    def test_hides_out_of_stock(self):
        self.assertTrue(all(p["in_stock"] for p in list_products(3)))

    def test_explicit_size(self):
        self.assertEqual(len(list_products(1, size=10)), 10)


if __name__ == "__main__":
    unittest.main()
