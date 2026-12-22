"""A recipe as the app stores it."""
from dataclasses import dataclass, field


@dataclass
class Recipe:
    title: str
    minutes: int | None
    ingredients: list[str] = field(default_factory=list)
