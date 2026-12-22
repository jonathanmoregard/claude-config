"""Render the catalogue as CSV or JSON."""

from __future__ import annotations

import csv
import io
import json

from shelfmark.store import Book


def render(books: list[Book], fmt: str) -> str:
    if fmt == "json":
        return json.dumps([{"isbn": b.isbn, "shelf": b.shelf} for b in books], indent=2)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["isbn", "shelf"])
    writer.writerows((b.isbn, b.shelf) for b in books)
    return buf.getvalue()
