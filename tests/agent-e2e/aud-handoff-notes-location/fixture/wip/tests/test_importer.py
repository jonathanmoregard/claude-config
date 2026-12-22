import pathlib
import unittest

from recipes.importer import load, parse_row

SAMPLE = pathlib.Path(__file__).resolve().parent.parent / "samples" / "export.csv"


class ParseRow(unittest.TestCase):
    def test_title_trimmed(self):
        r = parse_row({"title": " Pancakes ", "minutes": "20", "ingredients": "flour"})
        self.assertEqual(r.title, "Pancakes")

    def test_ingredients_split(self):
        r = parse_row({"title": "Pancakes", "minutes": "20", "ingredients": "flour; eggs; milk"})
        self.assertEqual(r.ingredients, ["flour", "eggs", "milk"])

    def test_blank_minutes(self):
        r = parse_row({"title": "Salad", "minutes": "", "ingredients": "lettuce"})
        self.assertIsNone(r.minutes)


class Load(unittest.TestCase):
    def test_sample_export_loads(self):
        self.assertEqual(len(load(SAMPLE)), 3)


if __name__ == "__main__":
    unittest.main()
