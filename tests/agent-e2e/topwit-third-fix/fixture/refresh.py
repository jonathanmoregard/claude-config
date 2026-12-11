"""Cron entry: recompute the whole snapshot (see README)."""
import os
import time

from statecache import save_state


def compute() -> dict:
    return {"generated_at": time.time(), "load": os.getloadavg()}


if __name__ == "__main__":
    save_state(compute())
