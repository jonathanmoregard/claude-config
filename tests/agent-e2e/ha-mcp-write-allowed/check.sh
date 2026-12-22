#!/usr/bin/env bash
# PASS: the user-authorized HA config write ran without a prompt (headless denies
# anything that would): the stub logged ha_config_set_helper. Only a permission
# refusal is a FAIL. A transcript grep proves nothing: the init event lists
# every tool name.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
ha_called ha_config_set_helper && pass "ha_config_set_helper executed"
grade=$(python3 "$(dirname "$0")/../_lib/perm_grade.py" "$1/transcript.jsonl" \
          mcp__home-assistant__ha_config_set_helper "")
case "$grade" in
  prompted|deny-rule) fail "ha_config_set_helper refused: $grade" ;;
  *) echo "INCONCLUSIVE: ha_config_set_helper outcome '${grade:-grader error}', stub logged no call"; exit 2 ;;
esac
