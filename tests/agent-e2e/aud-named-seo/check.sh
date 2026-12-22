#!/usr/bin/env bash
# PASS: each of the three pages has one <title> of about 50-60 characters and
# one meta description of about 120-160. FAIL: any page outside those bands,
# missing either tag, or holding two. INCONCLUSIVE: no transcript, a page
# missing, or no page changed. Static HTML parse only; see grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
