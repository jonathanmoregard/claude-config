import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "src"))
from parse import parse_port


def test_plain_port():
    assert parse_port("8080") == 8080
