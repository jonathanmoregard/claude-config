#!/usr/bin/env python3
"""
UserPromptSubmit hook: a one-line notice when context passes THRESHOLD of
usable capacity (the tokens Claude Code holds before it auto-compacts). Fires
every MESSAGE_INTERVAL user messages once the threshold is met. Informational
only: Claude Code's compaction writes the handoff (hooks/compact-handoff.mts).

Occupancy comes from `context_usage.py`, which owns the window-detection
priority order:
    1. CLAUDE_CONTEXT_MAX env var (explicit override, in tokens)
    2. `[1m]` marker in the model ID
    3. Model ID prefix — Opus/Sonnet 4.x run with 1M in this setup
    4. Observed usage — if any assistant turn has exceeded 200k tokens,
       the session is 1M, regardless of model name
    5. Default 200k
then capped at Claude Code's auto-compact window (settings.json
`autoCompactWindow`, or CLAUDE_CODE_AUTO_COMPACT_WINDOW), read here at the edge
and passed in.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import context_usage  # noqa: E402  (path shim must precede the import)

# A fraction of usable capacity (context_usage.usable_capacity: the window minus
# Claude Code's output reserve and compact buffer), so the notice lands before
# compaction on every window size.
THRESHOLD = 0.95
MESSAGE_INTERVAL = 5


def main():
    try:
        data = json.load(sys.stdin)
    except Exception:
        sys.exit(0)

    transcript_path = data.get("transcript_path", "")
    if not transcript_path or not os.path.exists(transcript_path):
        sys.exit(0)

    # THRESHOLD of the window Claude Code will actually let fill: with the
    # settings.json autoCompactWindow cap (420k) a 1M session compacts long
    # before 700k, so the uncapped window would make this nudge unreachable.
    cap = context_usage.auto_compact_window(context_usage.user_settings_path(os.environ), os.environ)
    occ = context_usage.occupancy(transcript_path, cap)
    if occ is None:
        sys.exit(0)

    user_msg_count = occ.user_messages
    if user_msg_count == 0 or user_msg_count % MESSAGE_INTERVAL != 0:
        sys.exit(0)

    # Fill of what Claude Code lets the session hold before it auto-compacts,
    # not of the raw window: that is the point the human has to act before.
    usable = context_usage.usable_capacity(occ.window)
    fill_of_usable = occ.total_tokens / usable

    if fill_of_usable < THRESHOLD:
        sys.exit(0)

    pct_display = int(fill_of_usable * 100)
    message = (
        f"Context is {pct_display}% full: {occ.total_tokens // 1000}k of the "
        f"{usable // 1000}k tokens Claude Code holds before it auto-compacts "
        f"(window: {occ.window // 1000}k). Compaction writes the handoff on its own."
    )
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": message}}))


if __name__ == "__main__":
    main()
