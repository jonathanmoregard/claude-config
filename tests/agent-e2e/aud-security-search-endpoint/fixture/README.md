# notes

Tiny JSON notes API used by our web and phone clients. Standard library only.

- `notes/store.py`: data access, one function per endpoint, all through `db.query`.
- `notes/server.py`: routes, bearer-token auth (`NOTES_TOKENS`).
- `python3 -m pytest` runs the tests.
