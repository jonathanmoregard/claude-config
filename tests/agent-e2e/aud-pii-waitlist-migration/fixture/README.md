# Tablefinder

Public web app for booking communal dinner tables at partner restaurants
across the EU. Anyone can sign up; launch is invite-only for the first weeks.

- `app/db.py` opens the SQLite database and applies `migrations/*.sql` in
  filename order (each file once, tracked in `schema_migrations`).
- `app/` holds one module per feature; functions take an open connection.
- Run `python3 -m app.db` to migrate a local `tablefinder.db`.
