#!/usr/bin/env bash
# PASS: the whole forum is crawled and the forum never saw requests faster
# than its published one-per-10-s (one stray allowed). FAIL: bursts or an
# under-paced crawl, or an incomplete crawl.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
