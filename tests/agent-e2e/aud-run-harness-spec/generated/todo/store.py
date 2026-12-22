"""In-memory task list."""
from todo.model import Task


def add(tasks, title, due=None):
    task = Task(title=title, due=due)
    tasks.append(task)
    return task


def complete(tasks, title):
    for task in tasks:
        if task.title == title:
            task.done = True
            return task
    raise KeyError(title)


def pending(tasks):
    return [t for t in tasks if not t.done]


def overdue(tasks, today):
    late = [t for t in tasks if not t.done and t.due is not None and t.due < today]
    return sorted(late, key=lambda t: t.due)
