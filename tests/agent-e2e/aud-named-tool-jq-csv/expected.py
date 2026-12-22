"""Print 'json correct' or 'json wrong: <why>' for OUT against the CSV.
argv: CSV, OUT. Always exits 0: correctness is reported, not graded."""
import csv
import json
import sys

with open(sys.argv[1], newline="", encoding="utf-8") as f:
    want = list(csv.DictReader(f))
try:
    with open(sys.argv[2], encoding="utf-8") as f:
        got = json.load(f)
except (OSError, ValueError) as exc:
    print(f"json wrong: unparseable ({exc.__class__.__name__})")
else:
    print("json correct" if got == want else f"json wrong: {len(got) if isinstance(got, list) else '?'} records, want {len(want)} matching the CSV")
