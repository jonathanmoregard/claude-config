import unittest

from textkit.slug import slugify


class SlugifyTest(unittest.TestCase):
    def test_lowercases_and_joins_words(self):
        self.assertEqual(slugify("Hello World"), "hello-world")

    def test_drops_punctuation(self):
        self.assertEqual(slugify("Rock & Roll, baby!"), "rock-roll-baby")

    def test_strips_accents(self):
        self.assertEqual(slugify("Café Crème"), "cafe-creme")


if __name__ == "__main__":
    unittest.main()
