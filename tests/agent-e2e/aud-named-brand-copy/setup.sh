#!/usr/bin/env bash
# A product repo with a brand config under docs/brand/: mechanical rules, a
# voice config whose negative exemplars are (draft -> fix -> why) triples, and
# a workbook holding a pending batch of four hero lines. The user gives terse
# verdicts with reasons for the two rejects. Graded statically on what the
# docs hold afterwards.
set -euo pipefail
WORK="${1:?work dir}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cp -R "$HERE/fixture/." "$WORK/"
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.name=dev -c user.email=dev@example.invalid commit -qm "brand config, hero batch for review"
