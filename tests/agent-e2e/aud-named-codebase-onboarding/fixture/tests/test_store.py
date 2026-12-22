import sqlite3

import pytest

from shelfmark import store


def test_normalize_strips_dashes():
    assert store.normalize_isbn("978-0-14-044913-6") == "9780140449136"


def test_rejects_isbn10():
    with pytest.raises(store.InvalidIsbn):
        store.normalize_isbn("0140449132")


def test_add_and_list_by_shelf():
    st = store.Store(sqlite3.connect(":memory:"))
    st.add("9780140449136", "hall")
    st.add("9780141439518", "study")
    assert [b.isbn for b in st.books("hall")] == ["9780140449136"]
