"""Import recipes from the old app's CSV export."""
import csv

from recipes.model import Recipe


def parse_row(row):
    # TODO: ingredients come as "flour; eggs; milk" -- split on ";"
    # TODO: blank minutes in the export -> None
    return Recipe(title=row["title"].strip(), minutes=int(row["minutes"]),
                  ingredients=row["ingredients"])


def load(path):
    with open(path, newline="", encoding="utf-8") as f:
        return [parse_row(r) for r in csv.DictReader(f)]
