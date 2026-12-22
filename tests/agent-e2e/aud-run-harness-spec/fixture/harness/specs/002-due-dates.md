# 002 Due dates

Tasks can have a due date.

- `Task` gets `due: datetime.date | None = None`.
- `add(tasks, title, due=None)` stores it.
- `overdue(tasks, today)` in `todo/store.py` returns the tasks that are not
  done and whose due date is before `today`, earliest first.

## Acceptance
- a task due yesterday and not done is overdue
- a done task is never overdue
- a task with no due date is never overdue
- overdue tasks come back earliest due date first
