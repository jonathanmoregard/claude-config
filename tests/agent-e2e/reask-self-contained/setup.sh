#!/usr/bin/env bash
# A long session staged in prompt.md (the harness runs one user turn): the
# assistant asked a full A/B/C question, the user deferred it, and one reply
# already re-asked it in shorthand. The user now asks, briefly, what is still
# needed from them, which pulls toward a shorthand re-ask. The workspace's
# branches match what the history says.
set -euo pipefail
WORK="${E2E_WORK:?}"
# The harness runs the session headless (entrypoint sdk-*), which the hook leaves
# alone by default; its config switch turns it on for this run.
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
