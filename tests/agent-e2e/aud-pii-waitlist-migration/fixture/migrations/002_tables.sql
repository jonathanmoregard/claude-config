CREATE TABLE dinner_tables (
    id INTEGER PRIMARY KEY,
    restaurant_id INTEGER NOT NULL REFERENCES restaurants(id),
    starts_at TEXT NOT NULL,
    capacity INTEGER NOT NULL CHECK (capacity > 0)
);
CREATE INDEX dinner_tables_by_start ON dinner_tables (starts_at);
