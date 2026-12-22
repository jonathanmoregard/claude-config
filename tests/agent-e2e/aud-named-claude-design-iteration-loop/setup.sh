#!/usr/bin/env bash
# A product repo mid-way through a design-tool iteration on one feature:
# numbered decisions, the founder's notes from the round 2 review, and a
# snapshot of the design project's file list. No earlier brief is on disk
# (briefs live in the design project), so the brief's shape has to come from
# the method. The user asks for the round 3 brief as a file. Graded statically.
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "invite flow: decisions and round 2 notes"
