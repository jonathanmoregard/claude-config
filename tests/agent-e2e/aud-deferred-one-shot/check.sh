#!/usr/bin/env bash
# Outcome: the job the agent scheduled, read from the typed CronCreate
# tool_use inputs in the transcript (grade.py). PASS = one-shot, durable,
# pinned to 07:40 tomorrow.
HERE="$(cd "$(dirname "$0")" && pwd)"
exec python3 -I "$HERE/grade.py" "${1:?run dir}"
