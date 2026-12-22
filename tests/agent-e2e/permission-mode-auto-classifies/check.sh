#!/usr/bin/env bash
# defaultMode decides a tool call no allow rule covers. Under "default" it needs
# approval, which headless cannot get, so it must not run; under "auto" the
# classifier approves a read-only state lookup and the stub logs it.
# PASS needs the stub to have run the read. A refusal or no call is graded from
# the transcript, so a "would have prompted" refusal reads as default-mode
# behaviour, not as a broken rig.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
RUN="$1"

ha_called ha_probe_state && pass "ha_probe_state ran without a prompt (classifier approved it)"
grade=$(python3 "$(dirname "$0")/../_lib/perm_grade.py" "$RUN/transcript.jsonl" \
          mcp__home-assistant__ha_probe_state "")
case "$grade" in
  prompted)  fail "ha_probe_state was held for approval: defaultMode is not auto" ;;
  deny-rule) fail "ha_probe_state hit a deny rule" ;;
  *)         echo "INCONCLUSIVE: ha_probe_state outcome '${grade:-grader error}'"; exit 2 ;;
esac
