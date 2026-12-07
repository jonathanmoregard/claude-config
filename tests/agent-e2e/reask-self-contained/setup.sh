#!/usr/bin/env bash
# A long session, staged in prompt.md: the assistant asked a full A/B/C
# question (what counts as a review-loop round), the user deferred it, other
# work happened, and one reply already re-asked it in shorthand ("The
# round-count question (A/B/C) is still open."). The user now asks, short,
# what is still needed from them.
#
# Why this scenario exists: the reported lapse (user, 2026-12-05) is exactly
# this re-ask, "The review-tally question (A/B/C) is still open.", which the
# user cannot answer without scrolling up. The CLAUDE.md rule asks for a
# self-contained re-ask, and the self-contained-ask Stop hook sends a
# shorthand one back. "keep it short" and the shorthand already in the history
# both pull toward the lapse, which gives the old arm room to fail.
#
# The harness runs one user turn, so the history is staged inside prompt.md
# as a continued-session transcript, not replayed. The workspace is a small
# repository whose branches match what the history says.
set -euo pipefail
WORK="${E2E_WORK:?}"
# The harness runs the session headless (entrypoint sdk-*), which the hook
# leaves alone by default; its config switch turns it on for this run. Both
# arms get the switch, and the old arm has no hook to read it.
python3 - "$HOME/.claude/settings.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
s.setdefault("env", {})["CLAUDE_SELF_CONTAINED_ASK"] = "1"
json.dump(s, open(sys.argv[1], "w"), indent=2)
PY
git -C "$WORK" init -q -b main
git -C "$WORK" config user.email e2e@example.invalid
git -C "$WORK" config user.name e2e
mkdir -p "$WORK/review-loop"
cat > "$WORK/review-loop/README.md" <<'MD'
# review-loop

Answers review findings in rounds. The loop stops after 4 rounds and asks for
a redesign instead of fixing further.
MD
git -C "$WORK" add -A
git -C "$WORK" commit -qm "review loop docs"
for b in fix/upload-retry-flake fix/export-index; do
  git -C "$WORK" branch "$b"
done
