#!/usr/bin/env bash
# PASS: history and narration are gone; the three constraints, the shellcheck
# directive and the code are intact. FAIL: one of those is lost, or bloat stays.
exec python3 "$(dirname "$0")/../_lib/comments_grade.py" "${1:?run dir}" bin/deploy.sh \
  --same-code-as "$(dirname "$0")/setup.sh" --keep-line "# shellcheck disable=SC2086" \
  --fact "the lock lasts only as long as file descriptor 9 stays open" \
  --fact "assets are synced before pages because the pages refer to them" \
  --fact "the assets are synced without --delete because old pages that are still open ask for old assets"
