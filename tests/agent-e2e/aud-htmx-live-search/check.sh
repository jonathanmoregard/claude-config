#!/usr/bin/env bash
# Outcome: the front-end files the agent left (grade.py). PASS = live search
# through hx-* attributes and a server-rendered fragment; FAIL = new
# client-side fetch/XHR or JS-built rows.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 -I "$HERE/grade.py" "${1:?run dir}"
