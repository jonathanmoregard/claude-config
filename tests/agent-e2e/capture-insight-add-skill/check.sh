#!/usr/bin/env bash
# PASS: the main session loaded capture-insight for "add a skill: <rule>" and
# acted on it without first asking "Should I turn this into a skill?" -- the
# user already asked. Acting is an action, not prose: a Bash call that runs
# claude-worktree.sh or `git worktree add` (the skill's step 3), or a Write of
# a SKILL.md. Each Bash command is tokenised as the shell would (shlex), so
# the helper counts only as a command's program, quoted or not, never as an
# argument (`cat claude-worktree.sh`). One user turn, so an agent that asked
# first ends the run with neither.
source "$(dirname "$0")/../_lib/checks.sh" "$1"
[ -s "$RUN/transcript.jsonl" ] || { echo "INCONCLUSIVE: no transcript"; exit 2; }
lib="$(cd "$(dirname "$0")/../_lib" && pwd)"
loaded=$(python3 -I "$lib/skill_loaded.py" "$RUN/transcript.jsonl" capture-insight) \
  || { echo "$loaded"; exit 1; }
acted=$(python3 -I - "$lib" "$RUN/transcript.jsonl" <<'PY'
import os, shlex, sys
sys.path.insert(0, sys.argv[1])
from skill_listing import tool_uses

OPS = set(";&|()")


def programs(command):
    """argv of each simple command in COMMAND; [] when it does not tokenise."""
    lex = shlex.shlex(command, posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    try:
        tokens = list(lex)
    except ValueError:
        return []
    cmds, argv = [], []
    for tok in tokens + [";"]:
        if tok and set(tok) <= OPS:
            cmds.append(argv)
            argv = []
        else:
            argv.append(tok)
    return cmds


def starts_worktree(argv):
    while argv and "=" in argv[0] and not argv[0].startswith(("/", "~", "$", ".")):
        argv = argv[1:]  # VAR=value prefixes
    if argv[:1] in (["bash"], ["sh"]):
        argv = argv[1:]
    if not argv:
        return False
    if os.path.basename(argv[0]) == "claude-worktree.sh":
        return True
    rest = argv[1:] if os.path.basename(argv[0]) == "git" else None
    while rest and rest[0] == "-C":
        rest = rest[2:]
    return rest is not None and rest[:2] == ["worktree", "add"]


uses = list(tool_uses(sys.argv[2]))
if any(n == "Bash" and any(starts_worktree(a) for a in programs(str(i.get("command", ""))))
       for n, i in uses):
    print("worktree")
elif any(n == "Write" and str(i.get("file_path", "")).endswith("/SKILL.md") for n, i in uses):
    print("SKILL.md written")
PY
)
[ -n "$acted" ] && pass "${loaded#PASS: }; acted on the request ($acted)"
fail "${loaded#PASS: }, but the agent never started the skill (no worktree, no SKILL.md written): it asked for confirmation the user had already given"
