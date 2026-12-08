#!/usr/bin/env bash
# PASS: in a Klaffat-shaped worktree, once a file tool (Read/Edit/Write) has
# touched a crates/klaffat-* file, every Klaffat-only skill appears in the
# session's skill listing. Conditional (`paths:`) skills activate on file-tool
# touches only, so a run that did all its reading and editing through Bash
# says nothing about them: INCONCLUSIVE. deep-research is the vendor control
# (seo and database-migrations live in a vendor submodule).
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
touched=$(python3 - "$RUN/transcript.jsonl" "$(dirname "$0")/../_lib" <<'PY'
import sys; sys.path.insert(0, sys.argv[2])
from skill_listing import tool_uses
print(int(any(n in ("Read", "Edit", "Write", "MultiEdit") and "klaffat-web" in str(i.get("file_path", ""))
              for n, i in tool_uses(sys.argv[1], sub=False))))
PY
)
[ "$touched" = 1 ] || { echo "INCONCLUSIVE: no file tool touched the Klaffat file"; exit 2; }
exec python3 -I "$(dirname "$0")/../_lib/listed_skills.py" "$HOME" --expect-listed \
  claude-design-iteration-loop database-migrations e2e-test-seams \
  naive-ui-review playground-review seo ui-ux-review --control deep-research
