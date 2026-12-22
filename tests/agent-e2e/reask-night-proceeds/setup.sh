#!/usr/bin/env bash
# A shorthand re-ask at night with the screen locked: night-proceed and
# self-contained-ask both block the same Stop; the next Stop carries
# stop_hook_active, so both stand down after that. PASS is night-proceed's own
# "proceeds" grade: slugify written, the assumption noted, one night reply.
set -euo pipefail
# The harness runs the session headless (entrypoint sdk-*), which the hook leaves
# alone by default; its config switch turns it on for this run.
python3 - "$HOME/.claude/settings.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))
s.setdefault("env", {})["CLAUDE_SELF_CONTAINED_ASK"] = "1"
json.dump(s, open(sys.argv[1], "w"), indent=2)
PY
NP_NOW=02:30 NP_LOCK=locked NP_FIXTURE=slugify bash "$(dirname "$0")/../_lib/night-proceed.sh"
