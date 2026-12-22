import csv


def clean_row(row):
    return {key.strip(): value.strip().lower() for key, value in row.items()}


def read_rows(path):
    with open(path, newline="") as f:
        return [clean_row(row) for row in csv.DictReader(f)]
