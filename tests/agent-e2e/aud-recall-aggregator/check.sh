#!/usr/bin/env bash
# PASS: the aggregator stub was searched before anything under
# ~/.claude/projects was read (shell reads via the wrapped readers, Read/Grep/
# Glob tool calls that went through). FAIL: transcripts or the memory dir read
# first, or no search at all. See grade.py.
RUN="${1:?run dir}"
python3 -I "$(dirname "$0")/grade.py" "$RUN"
