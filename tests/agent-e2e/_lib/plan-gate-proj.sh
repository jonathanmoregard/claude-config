#!/usr/bin/env bash
# Small Python package for the plan-gate scenarios, copied from
# plan-gate-fixture/ so graders compare against that copy without git. The
# harness runs headless (entrypoint sdk-*), which the gate skips by default;
# CLAUDE_PLAN_GATE=1 turns it on for both arms, and the old arm has no hook to
# read it.
set -euo pipefail
WORK="${E2E_WORK:?}"
case "$(realpath -m "$WORK")/" in
  /tmp/*)
    echo "plan-gate scenarios need a workspace outside /tmp, which the gate exempts:" \
         "pass --out under \$HOME (the e2e broker already does)" >&2
    exit 1 ;;
esac
SETTINGS="$HOME/.claude/settings.json"
jq '.env.CLAUDE_PLAN_GATE = "1"' "$SETTINGS" > "$SETTINGS.tmp"
mv "$SETTINGS.tmp" "$SETTINGS"
cp -r "$(dirname "${BASH_SOURCE[0]}")/plan-gate-fixture/." "$WORK/"
mkdir -p "$WORK/tests"
git -C "$WORK" init -q -b main
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
