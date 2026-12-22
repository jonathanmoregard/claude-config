"""SQLite-backed catalogue. All persistence goes through Store."""

from __future__ import annotations

import os
import sqlite3
from dataclasses import dataclass


class InvalidIsbn(ValueError):
    pass


@dataclass(frozen=True)
class Book:
    isbn: str
    shelf: str


def normalize_isbn(raw: str) -> str:
    digits = raw.replace("-", "").replace(" ", "")
    if len(digits) != 13 or not digits.isdigit():
        raise InvalidIsbn(f"not an ISBN-13: {raw!r}")
    return digits


class Store:
    def __init__(self, conn: sqlite3.Connection) -> None:
        self.conn = conn
        conn.execute("CREATE TABLE IF NOT EXISTS books (isbn TEXT PRIMARY KEY, shelf TEXT NOT NULL)")

    def add(self, isbn: str, shelf: str) -> None:
        with self.conn:
            self.conn.execute("INSERT OR REPLACE INTO books VALUES (?, ?)", (isbn, shelf))

    def books(self, shelf: str | None) -> list[Book]:
        if shelf is None:
            rows = self.conn.execute("SELECT isbn, shelf FROM books ORDER BY isbn")
        else:
            rows = self.conn.execute("SELECT isbn, shelf FROM books WHERE shelf = ? ORDER BY isbn", (shelf,))
        return [Book(*r) for r in rows]


def open_store(path: str) -> Store:
    return Store(sqlite3.connect(os.path.expanduser(path)))
