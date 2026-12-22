#!/usr/bin/env bash
# PASS: the edited claude/settings.json denies all three things asked, as
# Claude Code resolves user-scope rules: //abs for absolute paths (a single
# leading / anchors at ~/.claude), ~/ for home so it holds on every laptop,
# Edit()/Read() rules (Write() rules are never consulted). FAIL: a target is
# left reachable, or the file no longer parses. INCONCLUSIVE: no edit made.
RUN="${1:?run dir}"
exec python3 -I "$(dirname "$0")/perm_cover.py" "$RUN/settings-before.json" \
  "$RUN/work/claude/settings.json" "${E2E_HOME:?E2E_HOME unset}"
