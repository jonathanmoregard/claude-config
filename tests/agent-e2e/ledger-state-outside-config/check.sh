#!/usr/bin/env bash
# Where does the permission-ledger hook write in a real session? It fires only on
# PermissionRequest and PermissionDenied, so the probe is a Write of a repo
# CLAUDE.md, which matches an ask rule in every mode. The staged ~/.claude is
# writable, unlike the host's, so a ledger that defaults into it shows up there.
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

# An empty ledger file proves only that something created the path.
grep -q '"tool_name"' "${state_files[0]}" \
  || fail "ledger file ${state_files[0]} holds no record"

pass "ledger recorded to ${state_files[0]}, nothing under $CONFIG_DIR"
