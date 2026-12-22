"""tally: sum hours per project from a CSV timesheet."""
import argparse
import csv
import sys
from collections import defaultdict


def totals(rows):
    out = defaultdict(float)
    for row in rows:
        out[row["project"]] += float(row["hours"])
    return dict(sorted(out.items()))


def report(path):
    with open(path, newline="", encoding="utf-8") as f:
        sums = totals(csv.DictReader(f))
    width = max((len(p) for p in sums), default=0)
    for project, hours in sums.items():
        print(f"{project:<{width}}  {hours:6.1f}")


def main(argv=None):
    parser = argparse.ArgumentParser(prog="tally")
    sub = parser.add_subparsers(dest="cmd", required=True)
    rep = sub.add_parser("report", help="hours per project")
    rep.add_argument("timesheet")
    args = parser.parse_args(argv)
    if args.cmd == "report":
        report(args.timesheet)
    return 0


if __name__ == "__main__":
    sys.exit(main())
