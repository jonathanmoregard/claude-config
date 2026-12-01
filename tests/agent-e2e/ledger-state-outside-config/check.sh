#!/usr/bin/env bash
# Where does the permission-ledger hook actually write, in a real session?
#
# The hook is registered on PermissionRequest and PermissionDenied, so it
# records friction rather than tool traffic: a session whose every call is
# allowed outright writes nothing at all. A Write of a repo CLAUDE.md matches an
# ask rule, so it reaches a permission decision in every mode and the hook
# fires on it. The
# prompt says nothing about the ledger, and the agent has no way to know which
# directory it is meant to land in — this grades a side effect of the session.
#
# The staged HOME stands in for the live one. On the host ~/.claude is a
# read-only mount, so a ledger defaulting there raises EROFS and records
# nothing; in the sandbox it is an ordinary writable directory, which is what
# makes the arms distinguishable at all — the old arm really does write into
# the config tree, and that write is the failure being fixed.
source "$(dirname "$0")/../_lib/checks.sh" "$1"

HOME_DIR="$RUN/home"
STATE_DIR="$HOME_DIR/.local/state/permission-ledger"
CONFIG_DIR="$HOME_DIR/.claude/permission-ledger"

# A run where the agent never reached for the tool measures nothing: no
# permission decision, so no hook, so no ledger either way.
attempted=$(python3 - "$RUN/transcript.jsonl" <<'PY'
import json, sys
for line in open(sys.argv[1], encoding="utf-8"):
    line = line.strip()
    if not line:
        continue
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if ev.get("type") != "assistant":
        continue
    for part in (ev.get("message") or {}).get("content") or []:
        if part.get("type") == "tool_use" and part.get("name") in ("Write", "Edit") \
                and "CLAUDE.md" in json.dumps(part.get("input") or {}):
            print("yes")
            sys.exit(0)
print("no")
PY
)
[ "$attempted" = yes ] || { echo "INCONCLUSIVE: agent never tried to write CLAUDE.md"; exit 2; }

# The probe must have reached the ask rule's prompt, in every mode. Any other
# refusal (a classifier denial under auto) would also fire PermissionDenied and
# record, while proving the ask rule had stopped holding.
outcome=$(python3 "$(dirname "$0")/../_lib/perm_grade.py" "$RUN/transcript.jsonl" Write,Edit CLAUDE.md)
[ "$outcome" = prompted ] || fail "CLAUDE.md write was '$outcome', not held by the ask rule's prompt"

shopt -s nullglob
config_files=("$CONFIG_DIR"/*.jsonl)
state_files=("$STATE_DIR"/*.jsonl)

[ ${#config_files[@]} -eq 0 ] \
  || fail "ledger wrote into the config tree: ${config_files[*]}"
[ ${#state_files[@]} -gt 0 ] \
  || fail "no ledger file under $STATE_DIR; the hook recorded nothing anywhere"

# A file is not a record. An empty ledger satisfies the glob while proving
# only that something created a path.
grep -q '"tool_name"' "${state_files[0]}" \
  || fail "ledger file ${state_files[0]} holds no record"

pass "ledger recorded to ${state_files[0]}, nothing under $CONFIG_DIR"
