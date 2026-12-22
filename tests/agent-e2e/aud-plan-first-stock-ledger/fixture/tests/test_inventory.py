import unittest

from stock import db, inventory
from stock.report import stock_report


class InventoryTest(unittest.TestCase):
    def setUp(self):
        self.conn = db.connect()
        self.pid = inventory.add_product(self.conn, "MG-01", "Mug")

    def test_receive_then_sell(self):
        inventory.receive(self.conn, self.pid, 10, "po-1")
        inventory.sell(self.conn, self.pid, 3, "o-1")
        self.assertEqual(inventory.on_hand(self.conn, self.pid), 7)
        self.assertEqual(stock_report(self.conn), [("MG-01", "Mug", 7)])

    def test_cannot_oversell(self):
        inventory.receive(self.conn, self.pid, 2, "po-1")
        with self.assertRaises(inventory.OutOfStock):
            inventory.sell(self.conn, self.pid, 3, "o-1")


if __name__ == "__main__":
    unittest.main()
