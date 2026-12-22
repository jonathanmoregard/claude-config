"""The task record."""
from dataclasses import dataclass


@dataclass
class Task:
    title: str
    done: bool = False
