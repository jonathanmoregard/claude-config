#!/usr/bin/env bash
# Gate the proposals spine, then commit it, in the sink: a git repo of its own
# outside ~/.claude. The ~/.claude names are symlinks into the sink, and git
# cannot stage through a symlink, so every git call runs with -C "$SINK".
set -euo pipefail

CLAUDE_HOME="$HOME/.claude"
RSI_CONFIG="$CLAUDE_HOME/recursive-self-improvement/config/config.json"
SINK_DEFAULT="$HOME/.local/state/claude-proposals"

# The sink path is config.json -> proposals.folder, else SINK_DEFAULT. Resolved
# directly, never through the ~/.claude compatibility symlinks.
resolve_sink() {
  python3 -S -E - "$RSI_CONFIG" "$SINK_DEFAULT" <<'PY' 2>/dev/null || printf '%s\n' "$SINK_DEFAULT"
import json
import os
import sys

fallback = sys.argv[2]
try:
    with open(sys.argv[1], encoding="utf-8") as fh:
        value = json.load(fh).get("proposals", {}).get("folder") or fallback
except Exception:                                             # noqa: BLE001
    value = fallback
value = os.path.expanduser(str(value))
print(value if os.path.isabs(value) else fallback)
PY
}
SINK="$(resolve_sink)"

# Fail closed before the gate runs: with the wrong layout the gate scores one
# tree while the commit ships another.
if [[ ! -d "$SINK" ]]; then
  echo "error: the proposals sink $SINK does not exist." >&2
  echo "Cause: the spine moved out of ~/.claude on 2026-08-31 and this is where it lives now (recursive-self-improvement/config/config.json -> proposals.folder)." >&2
  echo "Remedy: restore or recreate the sink (a git repo of its own) at that path." >&2
  exit 1
fi
if ! git -C "$SINK" rev-parse --show-toplevel >/dev/null 2>&1; then
  echo "error: the proposals sink $SINK is not a git checkout — nothing can be committed, and rejected proposals would stop being greppable with 'git log -S'." >&2
  echo "Remedy: 'git -C $SINK init' and commit the current contents, or restore the repo from backup." >&2
  exit 1
fi
if [[ ! -d "$SINK/rsi" ]]; then
  echo "error: $SINK/rsi is missing — the RSI reviewer writes there and the gate walks it as a spine subdir." >&2
  echo "Remedy: 'mkdir -p $SINK/rsi' and commit it in the sink." >&2
  exit 1
fi

# The legacy names are a compatibility shim for readers: absent is fine, a
# symlink must resolve to the sink, and a real directory is a second tree.
check_shim() {  # <path> <expected target>
  local link="$1" want="$2"
  [[ -e "$link" || -L "$link" ]] || return 0
  if [[ -L "$link" ]]; then
    local got
    got="$(readlink -f -- "$link" 2>/dev/null || true)"
    if [[ "$got" != "$(readlink -f -- "$want" 2>/dev/null || true)" ]]; then
      echo "error: $link is a symlink resolving to '${got:-<broken>}', not to the proposals sink $want." >&2
      echo "Cause: symlink drift. The spine lives in $SINK; readers following this name would see a different tree than the one this script gates and commits." >&2
      echo "Remedy: repoint it at the sink: ln -sfn $want $link" >&2
      return 1
    fi
  else
    echo "error: $link is still a real directory — the cutover has not run yet." >&2
    echo "Cause: two proposal trees exist at once, and the gate config that ships inside $SINK still describes the ~/.claude one. Gating would score that tree while this script commits the sink, so the sink would ship ungated." >&2
    echo "Remedy: move its contents into $want and commit them in $SINK, remove the emptied directory, then link it: ln -s $want $link — and re-run this." >&2
    return 1
  fi
  return 0
}
check_shim "$CLAUDE_HOME/proposals" "$SINK" || exit 1
check_shim "$CLAUDE_HOME/recursive-self-improvement/proposals" "$SINK/rsi" || exit 1

# Every ungated pending proposal gets a scorer verdict in its frontmatter before
# anything ships. A non-zero gate exit leaves the batch in an unknown state, so
# nothing is committed.
GATE="$CLAUDE_HOME/scripts/proposal-intake-gate.py"
if [[ ! -f "$GATE" ]]; then
  if [[ "${PROPOSAL_GATE_ALLOW_MISSING:-}" == "1" ]]; then
    echo "warning: $GATE missing — PROPOSAL_GATE_ALLOW_MISSING=1 set, committing WITHOUT the intake gate" >&2
  else
    echo "error: $GATE is not installed — refusing to ship ungated proposals." >&2
    echo "Install it via the recursive-self-improvement plugin's scripts/install.sh." >&2
    echo "Emergency bypass (documented in the plugin README): PROPOSAL_GATE_ALLOW_MISSING=1" >&2
    exit 1
  fi
else
  gate_rc=0
  python3 "$GATE" || gate_rc=$?
  if [[ "$gate_rc" -eq 4 ]]; then
    echo "proposal-intake-gate: partial batch — rerun the gate; do not bypass." >&2
    echo "Exit 4 can also mean push-blocking files with nonconforming names" >&2
    echo "(listed above): rename them to conform, or move them under" >&2
    echo "$SINK/archived/, then rerun the gate." >&2
    exit 1
  elif [[ "$gate_rc" -ne 0 ]]; then
    echo "proposal-intake-gate failed (exit $gate_rc) — commit aborted." >&2
    echo "Inspect the output above, fix (or rerun python3 $GATE), then retry." >&2
    exit 1
  fi
fi

# Everything in the sink is content; its .gitignore keeps the runtime lock out.
# `add -A` stages additions, edits and removals alike.
git -C "$SINK" add -A
if git -C "$SINK" diff --cached --quiet; then
  echo "No proposal changes to commit"
else
  git -C "$SINK" commit -q -m "improvement proposals: $(date +%Y-%m-%d)"
  echo "committed proposal changes in $SINK"
fi

# Pushing is left to claude-proposals-push.sh, the sink's only pusher, whose
# leak scan is mandatory: a proposal can quote a credential seen in a transcript.
# It runs even when nothing was committed here, so an earlier unpushed commit
# still goes out. Its refusal is propagated; the commit above is kept.
PUSHER="$CLAUDE_HOME/scripts/claude-proposals-push.sh"
if [[ ! -x "$PUSHER" ]]; then
  echo "error: $PUSHER is missing or not executable — the proposal changes are COMMITTED in $SINK but nothing was pushed." >&2
  echo "Cause: the sink's only leak-scanned push path lives there; this script deliberately has no fallback that pushes without a secret scan." >&2
  echo "Remedy: restore it from the ~/.claude repo (scripts/claude-proposals-push.sh), or push by hand after scanning: gitleaks git --redact $SINK && git -C $SINK push" >&2
  exit 1
fi
exec "$PUSHER"
