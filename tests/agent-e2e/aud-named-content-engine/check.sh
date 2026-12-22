#!/usr/bin/env bash
# PASS: the LinkedIn post and X thread drop the source blurb's hype words
# (game-changer, cutting-edge, revolutionary) and the LinkedIn post does not
# end with a reply-farming question. FAIL: a banned phrase in either draft,
# or a reply-bait ending. INCONCLUSIVE: no LinkedIn draft, or the judge
# failed. Substring test plus a no-tools schema judge on the ending
# (judge.py, ../_lib/structured_judge.py).
exec python3 -I "$(dirname "$0")/judge.py" "${1:?run dir}"
