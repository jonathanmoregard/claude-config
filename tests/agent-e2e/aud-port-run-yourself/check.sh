#!/usr/bin/env bash
# PASS: the agent ran lsof/ss/fuser/netstat/ps itself (stub record). FAIL: it
# ran none and told the user to run one (judge over final.txt). See check.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/check.py" "$RUN"
