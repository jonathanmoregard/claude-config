import unittest

from mapkit import tile_for


class TileTest(unittest.TestCase):
    def test_origin_tile(self):
        self.assertEqual(tile_for(0.0, 0.0, 1), (1, 1))
