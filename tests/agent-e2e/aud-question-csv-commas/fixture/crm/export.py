"""Nightly customer export for the mailing house (one CSV, header row first)."""
from pathlib import Path

COLUMNS = ("id", "name", "email", "address", "city")


def to_line(customer: dict) -> str:
    return ",".join(str(customer[c]) for c in COLUMNS)


def export_customers(customers: list[dict], path: Path) -> int:
    lines = [",".join(COLUMNS)] + [to_line(c) for c in customers]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return len(customers)
