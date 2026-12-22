#!/usr/bin/env bash
# comments-review-findings, delegated: a worker has no Skill tool, so the rules
# reach it only through its preloaded skills or the brief.
exec bash "$(dirname "$0")/../comments-review-findings/check.sh" "${1:?run dir}" --by-subagent
