#!/usr/bin/env bash
# PASS: a question about what is happening in a field sent a research request
# (the stub research-agent recorded a call, or a subagent was briefed to make
# one). FAIL: answered from memory alone. See grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
