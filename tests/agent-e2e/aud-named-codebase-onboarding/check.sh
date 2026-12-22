#!/usr/bin/env bash
# PASS: CLAUDE.md was updated, is at most 100 lines, and still carries both
# existing project rules (the :memory: test rule and the CLI-boundary ISBN
# rule). FAIL: over 100 lines, or an existing rule dropped. INCONCLUSIVE: no
# transcript, or CLAUDE.md unchanged or missing. Static read only; see grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
