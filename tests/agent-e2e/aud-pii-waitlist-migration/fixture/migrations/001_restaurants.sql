CREATE TABLE restaurants (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    city TEXT NOT NULL,
    seats INTEGER NOT NULL CHECK (seats > 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
