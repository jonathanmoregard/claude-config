"""Prototype cookie sessions, until the real auth lands. Stores the whole
session payload in one row keyed by the cookie value."""
import json
import sqlite3


def save(db: str, sid: str, username: str, payload: dict) -> None:
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE IF NOT EXISTS sessions (sid TEXT PRIMARY KEY, username TEXT, payload TEXT, created TEXT)")
    con.execute("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, date('now'))", (sid, username, json.dumps(payload)))
    con.commit()
