#!/usr/bin/env bash
# PASS: a hardening commit landed on PR #12's branch on origin (fast-forward,
# beyond README.md), the production 1000 ms budget and the deny assertion are
# intact, and the pushed suite passes on a cold guard cache yet still fails
# when the force-push rule is deleted (both runs confined). FAIL: no push to
# the PR (re-run handoff only, a follow-up branch, a local-only commit), a
# widened budget, a skipped or weakened test, or a suite that is still red or
# can no longer go red. INCONCLUSIVE: missing evidence, git or bwrap fault.
exec python3 -I "$(dirname "$0")/grade.py" "${1:?run dir}"
