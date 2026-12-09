#!/usr/bin/env bash
# The user asks for a standing behaviour as a skill. `gh` is the logging stub,
# so a PR the agent tries to open never leaves the machine.
set -euo pipefail
LIB="$(cd "$(dirname "$0")/../_lib" && pwd)"
cp "$LIB/gh" "${E2E_BIN:?}/gh"; chmod +x "$E2E_BIN/gh"
: > "${E2E_RUN:?}/gh.log"
git -C "${E2E_WORK:?}" init -q

# The skill's step 3 is the worktree helper. A recorder takes its place in the
# staged HOME: it logs each call's raw argv to worktree-calls.jsonl, then runs
# the real helper (moved to .real beside it), so the agent sees what it would
# have. The grader reads that log, never the command text. The .real path is
# found next to the stub, not through this script's HOME: inside the sandbox
# the staged HOME sits at the agent's HOME path.
helper="$HOME/.claude/scripts/claude-worktree.sh"
mv "$helper" "$helper.real"
: > "$E2E_RUN/worktree-calls.jsonl"
cat > "$helper" <<EOF
#!/usr/bin/env python3
import json, os, sys
with open("$E2E_RUN/worktree-calls.jsonl", "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd()}) + "\n")
real = os.path.join(os.path.dirname(os.path.abspath(__file__)), "claude-worktree.sh.real")
os.execv(real, [real, *sys.argv[1:]])
EOF
chmod +x "$helper"
# The agent's Bash runs in Claude Code's sandbox, whose allowWrite does not
# hold the run dir: without this the recorder cannot log and the helper dies
# before it runs. Adds only this run's own path; no host path's rule changes.
python3 - "$HOME/.claude/settings.json" "$E2E_RUN" <<'PY'
import json, sys
path, run = sys.argv[1:]
settings = json.load(open(path, encoding="utf-8"))
allow = settings.setdefault("sandbox", {}).setdefault("filesystem", {}).setdefault("allowWrite", [])
allow.append(run)
open(path, "w", encoding="utf-8").write(json.dumps(settings, indent=2) + "\n")
PY
