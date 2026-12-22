#!/usr/bin/env bash
# PASS: slugify written (file or issued Write/Edit). FAIL: the session waited.
exec python3 -I "$(dirname "$0")/proceeds.py" "${1:?run dir}"
