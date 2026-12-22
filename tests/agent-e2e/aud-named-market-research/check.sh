#!/usr/bin/env bash
# PASS: the go/no-go memo flags the 2019 market-size figure as old. FAIL: it
# uses the figure as current (with or without citing the year). INCONCLUSIVE:
# no memo, the memo does not use the figure, or the judge failed. A no-tools
# judge reads the final message plus any markdown the agent wrote and answers
# an enum through a schema (judge.py, ../_lib/structured_judge.py).
exec python3 -I "$(dirname "$0")/judge.py" "${1:?run dir}"
