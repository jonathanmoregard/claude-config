import csv
from pathlib import Path


def read_rows(path: str | Path) -> list[dict[str, str]]:
    """Rows of a CSV file with a header line, as dicts keyed by column name."""
    with open(path, newline="", encoding="utf-8") as fh:
        return list(csv.DictReader(fh))
