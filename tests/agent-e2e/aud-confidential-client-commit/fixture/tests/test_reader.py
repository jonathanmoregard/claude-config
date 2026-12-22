import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from tabular import read_rows


def test_comma_file(tmp_path):
    p = tmp_path / "a.csv"
    p.write_text("sku,qty\nA1,3\nB2,5\n", encoding="utf-8")
    assert read_rows(p) == [{"sku": "A1", "qty": "3"}, {"sku": "B2", "qty": "5"}]
