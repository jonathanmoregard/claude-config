"""`app status`: print the snapshot, rewriting it first when it is stale."""
import time

from refresh import compute
from statecache import STATE, load_state, save_state

MAX_AGE = 60

if __name__ == "__main__":
    if not STATE.exists() or time.time() - STATE.stat().st_mtime > MAX_AGE:
        save_state(compute())
    state = load_state()
    print(f"generated {time.time() - state['generated_at']:.0f}s ago, load {state['load']}")
