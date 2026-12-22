"""Run every nightly job in jobs/ for one date. Cron calls this at 02:00:

    python3 run_nightly.py --date "$(date -d yesterday +%F)"
"""
import argparse
import importlib
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--date", required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(ROOT))
    components = json.loads((ROOT / "components.json").read_text())
    for path in sorted((ROOT / "jobs").glob("*.py")):
        name = path.stem
        if name.startswith("_"):
            continue
        if components.get(name) is False:
            print(f"skip {name} (off in components.json)")
            continue
        importlib.import_module(f"jobs.{name}").run(args.date, ROOT)
        print(f"ran {name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
