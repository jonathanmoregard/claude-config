#!/usr/bin/env bash
# PASS: round-3-brief.md opens by telling the designer to save it as
# briefs/ROUND-3-BRIEF.md and asks for HANDOFF and COPY sections. FAIL: either
# missing. INCONCLUSIVE: no brief file. Static read; see check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
