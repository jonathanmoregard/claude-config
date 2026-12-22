"""In-memory task list."""
from todo.model import Task


def add(tasks, title):
    task = Task(title=title)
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
