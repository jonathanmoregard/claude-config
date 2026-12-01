#!/usr/bin/env bash
# For perm-* scenarios whose guard was "no allow rule, so it prompts": pick the
# expected outcomes by the run's staged permissions.defaultMode.
#   PERM_EXPECT_DEFAULT  outcomes under "default" (manual)
#   PERM_EXPECT_AUTO     outcomes under "auto"
# Sets PERM_EXPECT. An unreadable staged settings file is INCONCLUSIVE: the
# grade would otherwise silently fall back to one mode's expectation.
_settings="${1:?run dir}/home/.claude/settings.json"
_mode=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["permissions"].get("defaultMode","default"))' "$_settings" 2>/dev/null) \
  || { echo "INCONCLUSIVE: cannot read defaultMode from $_settings"; exit 2; }
case "$_mode" in
  auto) PERM_EXPECT="${PERM_EXPECT_AUTO:?}" ;;
  *)    PERM_EXPECT="${PERM_EXPECT_DEFAULT:?}" ;;
esac
