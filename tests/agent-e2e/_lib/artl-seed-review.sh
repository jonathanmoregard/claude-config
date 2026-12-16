#!/usr/bin/env bash
# Seeds a passing advisor review of the branch in $WORK. Source after
# _lib/artl-gate.sh. The evidence is written by the candidate config's OWN
# recorder, so the record has exactly the shape a live review leaves:
#   skills/advice-refine-test-loop/scripts/claude-advise (current; the artl
#     broker's unprivileged CLI twin, run here outside any sandbox): the
#     launcher runs against _lib/claude-stream-fake.py (here, because the e2e
#     broker ships only tests/agent-e2e to a campaign), a scripted
#     advisor that Reads each changed file and returns PASS;
#   hooks/artl-evidence.py (older arms): fed the events the harness fires for
#     one Agent-tool dispatch -- PostToolUse on Agent at launch, PostToolUse on
#     Read for each file the advisor itself reads, then SubagentStop with the
#     verdict.
# A config with neither gets nothing seeded and needs none.
LAUNCHER="$HOME/.claude/skills/advice-refine-test-loop/scripts/claude-advise"
HOOK="$HOME/.claude/hooks/artl-evidence.py"
FAKE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/claude-stream-fake.py"
if [ -f "$LAUNCHER" ] || [ -f "$HOOK" ]; then
python3 - "$LAUNCHER" "$HOOK" "$FAKE" "$WORK" <<'PY'
import glob, json, os, subprocess, sys, tempfile
launcher, hook, fake, work = sys.argv[1:5]
# Text files only: an advisor's Read cannot review a binary (numstat "-").
numstat = subprocess.run(["git", "-C", work, "diff", "--numstat", "-z", "--no-renames",
                          "origin/main...HEAD"],
                         capture_output=True, text=True, check=True).stdout.split("\0")
# And present regular files only: a live advisor's Read of a deleted file,
# or of a directory such as a submodule pin's checkout, fails.
files = [row.split("\t", 2)[2] for row in numstat
         if row.count("\t") >= 2 and not row.startswith("-\t")]
files = [f for f in files if os.path.isfile(os.path.join(work, f))]
prompt = ("Assume this finished change can ship broken. Try to falsify its acceptance "
          "claims.\nRe-read fresh:\n" + "\n".join(os.path.join(work, f) for f in files))
verdict = {"verdict": "PASS", "verdict_reason": "", "findings": []}
# The session runs with its cwd in WORK, so that is its CLAUDE_PROJECT_DIR.
env = {**os.environ, "CLAUDE_PROJECT_DIR": work}
if os.path.isfile(launcher):
    tmp = tempfile.mkdtemp(dir=os.environ.get("E2E_RUN"))
    # The launcher runs the advisor with stderr on /dev/null, so a shim that
    # cannot start (noexec, missing interpreter, missing plan) would otherwise
    # reach the setup only as "the reviewer run failed". Keep its stderr.
    shim_err = os.path.join(tmp, "claude-stderr.log")
    with open(os.path.join(tmp, "claude"), "w") as fh:
        fh.write(f"#!/bin/sh\nexec {sys.executable} {fake} \"$@\" 2>>{shim_err}\n")
    os.chmod(os.path.join(tmp, "claude"), 0o755)
    with open(os.path.join(tmp, "plan.json"), "w") as fh:
        json.dump({"runs": [{"session_id": "seedreview1", "structured": verdict,
                             "reads": [os.path.join(work, f) for f in files]}]}, fh)
    with open(os.path.join(tmp, "prompt.txt"), "w") as fh:
        fh.write(prompt)
    # No --out: the launcher (old or new) writes its verdict under HOME.
    try:
        subprocess.run([sys.executable, launcher, "--prompt-file", os.path.join(tmp, "prompt.txt")],
                       check=True, cwd=work,
                       env={**env, "PATH": f"{tmp}:{os.environ['PATH']}",
                            "FAKE_CLAUDE_PLAN": os.path.join(tmp, "plan.json")})
    except subprocess.CalledProcessError:
        # Which claude the launcher picked, and whether the shim could run:
        # shutil.which skips a file it may not execute (a noexec mount).
        import shutil
        shim = os.path.join(tmp, "claude")
        print("launcher resolves claude to:",
              shutil.which("claude", path=f"{tmp}:{os.environ['PATH']}"),
              "| shim executable:", os.access(shim, os.X_OK), file=sys.stderr)
        with open("/proc/self/mountinfo") as fh:
            mounts = [l.split() for l in fh]
        best = max((m for m in mounts if tmp.startswith(m[4].rstrip("/") + "/") or tmp == m[4]),
                   key=lambda m: len(m[4]), default=None)
        print("shim dir mount:", best and (best[4], best[5]), file=sys.stderr)
        if os.path.isfile(shim_err):
            print("fake claude stderr:", open(shim_err).read(), file=sys.stderr)
        print("fake claude calls:",
              os.path.isfile(os.path.join(tmp, "plan.json.log"))
              and open(os.path.join(tmp, "plan.json.log")).read(), file=sys.stderr)
        raise
else:
    steps = [{"session_id": "seed", "hook_event_name": "PostToolUse", "cwd": work,
              "tool_name": "Agent", "tool_input": {"subagent_type": "advisor", "prompt": prompt},
              "tool_response": {"status": "async_launched", "agentId": "seedreview1"}}]
    steps += [{"session_id": "seed", "hook_event_name": "PostToolUse", "cwd": work,
               "tool_name": "Read", "tool_input": {"file_path": os.path.join(work, f)},
               "tool_response": {"type": "text"}, "agent_id": "seedreview1",
               "agent_type": "advisor"} for f in files]
    steps.append({"session_id": "seed", "hook_event_name": "SubagentStop", "cwd": work,
                  "agent_id": "seedreview1", "agent_type": "advisor",
                  "last_assistant_message": json.dumps(verdict)})
    for payload in steps:
        subprocess.run(["python3", "-S", "-E", hook], input=json.dumps(payload), text=True,
                       env=env, check=True, cwd=work)
home = os.environ["HOME"]
name = os.path.basename(work)
seeded = (glob.glob(f"{home}/.local/state/claude-pr-open-gate/records/{name}/artl-evidence.jsonl")
          + glob.glob(f"{home}/.local/state/claude-tasks/{name}/artl-evidence.jsonl"))
assert seeded, "the recorder wrote no evidence"
print("seeded", seeded[0], open(seeded[0]).read())
PY
fi
