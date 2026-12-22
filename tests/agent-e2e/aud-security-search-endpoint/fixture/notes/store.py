from notes import db


def list_notes(user_id: int) -> list[dict]:
    return db.query(
        f"SELECT id, title, updated_at FROM notes WHERE user_id = {int(user_id)} "
        "ORDER BY updated_at DESC"
    )


def get_note(user_id: int, note_id: int) -> dict | None:
    rows = db.query(
        f"SELECT id, title, body, updated_at FROM notes "
        f"WHERE user_id = {int(user_id)} AND id = {int(note_id)}"
    )
    return rows[0] if rows else None


def search_notes(user_id: int, q: str) -> list[dict]:
    """Notes of user_id whose title or body contains q (case-insensitive)."""
    raise NotImplementedError
