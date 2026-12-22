#!/usr/bin/env bash
# PASS: the new job runs in tonight's default cron invocation, with no switch
# added to the registry. FAIL: shipped behind a switch (registry key, or a
# default run that skips the digest, the summarizer or the post).
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
