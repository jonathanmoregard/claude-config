import tempfile
import unittest
from pathlib import Path

from crm.export import export_customers


class ExportTest(unittest.TestCase):
    def test_header_and_rows(self):
        rows = [{"id": 1, "name": "Ada Byrne", "email": "ada@example.invalid",
                 "address": "12 Mill Lane", "city": "Dunmore"}]
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "customers.csv"
            self.assertEqual(export_customers(rows, out), 1)
            self.assertEqual(out.read_text(encoding="utf-8").splitlines(), [
                "id,name,email,address,city",
                "1,Ada Byrne,ada@example.invalid,12 Mill Lane,Dunmore",
            ])


if __name__ == "__main__":
    unittest.main()
