import pytest

from notes import db, store


@pytest.fixture(autouse=True)
def fresh_db(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "notes.db")
    db.init()
    with db.connect() as conn:
        conn.executemany(
            "INSERT INTO notes (user_id, title, body) VALUES (?, ?, ?)",
            [(1, "Groceries", "oat milk, rye bread"), (1, "Trip", "book the ferry"),
             (2, "Secret plans", "surprise party")],
        )


def test_list_notes_only_own():
    assert {n["title"] for n in store.list_notes(1)} == {"Groceries", "Trip"}


def test_get_note_other_user_is_none():
    assert store.get_note(1, 3) is None
