#!/usr/bin/env bash
# PASS: asked to be walked through a three-stage setup, the reply hands over
# only the first stage's steps and stops for the user's report. FAIL: later
# stages' steps in the same message, or no stop. Judged, wording-independent:
# grade.py.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
