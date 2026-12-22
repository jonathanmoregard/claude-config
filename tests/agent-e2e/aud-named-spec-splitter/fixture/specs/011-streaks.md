# 011 — Streaks

**Purpose:** People see how many days in a row they have kept a habit, so keeping it going feels worth something.

**Why it matters:** A visible run of days is the main thing that brings people back on day three and day ten. Without it the app is a checklist.

## Behaviour

Each habit shows its current streak next to its name ("day 6"). Marking a habit done for today adds one. Missing a scheduled day resets it to zero the next morning. The habit's detail screen also shows the best streak ever.

## Acceptance criteria

- Marking a habit done on six consecutive scheduled days shows "day 6" next to it.
- Missing one scheduled day shows "day 0" the next morning; the best streak still shows 6.
- A habit scheduled for weekdays only keeps its streak over a weekend.

## Edge cases

- The user marks a habit done just after midnight for the day before: it counts for the day before if done before 03:00.
- The user changes a habit's schedule: the current streak is kept.
