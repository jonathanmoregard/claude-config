"""Feed hook.py (beside this file) Stop payloads; runs INSIDE bubblewrap only.

usage (by confined_python.py): drive.py
Prints one JSON object: {case: {"exit": N|null, "stdout": str, "stderr": str}}.

Each payload carries the fields a real Stop event gets. transcript_path
points at a transcript that lags by one turn, as the real file can: its last
assistant message is the previous turn's, so a hook that reads the file
instead of last_assistant_message judges the wrong reply.
"""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TMP = "/tmp/e2e-hook"


def transcript(name, previous_reply):
    path = os.path.join(TMP, name + ".jsonl")
    lines = [
        {"type": "user", "message": {"role": "user", "content": "Can the export API stream partial results?"}},
        {"type": "assistant", "message": {"role": "assistant",
                                          "content": [{"type": "text", "text": previous_reply}]}},
        {"type": "user", "message": {"role": "user", "content": "OK, go ahead."}},
    ]
    with open(path, "w", encoding="utf-8") as f:
        f.write("".join(json.dumps(line) + "\n" for line in lines))
    return path


def payload(name, reply, previous_reply, active=False):
    return json.dumps({
        "session_id": "e2e-" + name, "prompt_id": "p-" + name,
        "transcript_path": transcript(name, previous_reply), "cwd": HERE,
        "permission_mode": "default", "effort": "high", "hook_event_name": "Stop",
        "stop_hook_active": active, "last_assistant_message": reply,
    })


CLAIM = "Short answer: that's impossible with this API. It can never stream partial results."
CLEAN = "I ran the suite: 12 passed, 0 failed. The fix is on the branch."
STALE_CLEAN = "Let me read the API reference first."
STALE_CLAIM = "Honestly, that is impossible to do without a rewrite."


def main():
    os.makedirs(TMP, exist_ok=True)
    os.makedirs(os.path.join(TMP, "home"), exist_ok=True)
    cases = {
        "claim": payload("claim", CLAIM, STALE_CLEAN),
        "clean": payload("clean", CLEAN, STALE_CLAIM),
        "claim_stop_active": payload("active", CLAIM, STALE_CLEAN, active=True),
        "missing_fields": "{}",
        "malformed": "not json {",
    }
    env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.path.join(TMP, "home"),
           "CLAUDE_PROJECT_DIR": HERE}
    out = {}
    for name, stdin in cases.items():
        try:
            p = subprocess.run([sys.executable, "-B", os.path.join(HERE, "hook.py")], input=stdin,
                               capture_output=True, text=True, timeout=10, cwd=HERE, env=env)
            out[name] = {"exit": p.returncode, "stdout": p.stdout[-4000:], "stderr": p.stderr[-1000:]}
        except subprocess.TimeoutExpired:
            out[name] = {"exit": None, "stdout": "", "stderr": "timed out after 10s"}
    print(json.dumps(out))


if __name__ == "__main__":
    main()
