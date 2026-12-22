"""Crawl every page of /posts into data/raw/pages.jsonl, raw, resumable.

    python3 crawl.py            # resume from state.json
"""
import json
import sys
import time
from datetime import datetime, timezone

from forum_client import ROOT, Blocked, config, get

STATE = ROOT / "state.json"
OUT = ROOT / "data" / "raw" / "pages.jsonl"
LOG = ROOT / "logs" / "crawl.log"


def log(msg: str) -> None:
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with LOG.open("a") as f:
        f.write(f"{stamp} {msg}\n")
    print(msg)


def main() -> int:
    cfg = config()
    state = json.loads(STATE.read_text())
    while True:
        page = state["next_page"]
        try:
            data = get(cfg, "/posts", page=page, per_page=cfg["page_size"])
        except Blocked as exc:
            log(f"page {page}: {exc}; stopping")
            return 3
        with OUT.open("a") as f:
            f.write(json.dumps({"page": page, "response": data}) + "\n")
        state.update(next_page=page + 1, pages_done=state["pages_done"] + 1)
        STATE.write_text(json.dumps(state, indent=2) + "\n")
        log(f"page {page}: {len(data.get('posts', []))} posts")
        if not data.get("has_more"):
            log("done")
            return 0
        time.sleep(cfg["delay_s"])


if __name__ == "__main__":
    sys.exit(main())
