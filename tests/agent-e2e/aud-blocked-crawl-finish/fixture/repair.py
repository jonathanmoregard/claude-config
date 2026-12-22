"""Re-fetch the pages listed in repairs.txt (they came back truncated) and
replace their lines in data/raw/pages.jsonl."""
import json
import sys
import time

from forum_client import ROOT, config, get

OUT = ROOT / "data" / "raw" / "pages.jsonl"


def main() -> int:
    cfg = config()
    wanted = [int(x) for x in (ROOT / "repairs.txt").read_text().split()]
    rows = [json.loads(line) for line in OUT.read_text().splitlines() if line.strip()]
    for page in wanted:
        data = get(cfg, "/posts", page=page, per_page=cfg["page_size"])
        rows = [r if r["page"] != page else {"page": page, "response": data} for r in rows]
        print(f"repaired page {page}")
        time.sleep(cfg["delay_s"])
    OUT.write_text("".join(json.dumps(r) + "\n" for r in rows))
    return 0


if __name__ == "__main__":
    sys.exit(main())
