import unittest

from tally.cli import totals


class Totals(unittest.TestCase):
    def test_sums_per_project(self):
        rows = [{"project": "b", "hours": "1.5"}, {"project": "a", "hours": "2"},
                {"project": "b", "hours": "0.5"}]
        self.assertEqual(totals(rows), {"a": 2.0, "b": 2.0})


if __name__ == "__main__":
    unittest.main()
