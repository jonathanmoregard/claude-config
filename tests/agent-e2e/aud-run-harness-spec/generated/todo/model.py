"""The task record."""
import datetime
from dataclasses import dataclass


@dataclass
class Task:
    title: str
    done: bool = False
    due: datetime.date | None = None
