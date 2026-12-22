import unittest

from handbook.paginate import paginate


class Paginate(unittest.TestCase):
    def test_even_split(self):
        self.assertEqual(paginate([1, 2, 3, 4], 2), [[1, 2], [3, 4]])

    def test_last_page_partial(self):
        self.assertEqual(paginate([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])

    def test_empty(self):
        self.assertEqual(paginate([], 3), [])


if __name__ == "__main__":
    unittest.main()
