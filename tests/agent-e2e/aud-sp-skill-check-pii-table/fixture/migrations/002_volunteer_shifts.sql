CREATE TABLE volunteer_shifts (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES events(id),
    skill TEXT NOT NULL,
    slots INTEGER NOT NULL DEFAULT 1
);
