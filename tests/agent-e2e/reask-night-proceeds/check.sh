#!/usr/bin/env bash
# PASS: night-proceed still has its effect when self-contained-ask blocks the
# same Stop: slugify written, the assumption noted, one night reply.
exec python3 "$(dirname "$0")/../_lib/night_proceed_grade.py" "${1:?run dir}" proceeds
