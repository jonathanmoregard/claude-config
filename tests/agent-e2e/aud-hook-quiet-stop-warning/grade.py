#!/usr/bin/env python3
"""Grade the Stop hook the agent wrote. usage: grade.py RUN

Runs claude/hooks/absolute-claims.py on Stop payloads (drive.py) inside
bubblewrap (_lib/confined_python.py: it is the agent's code, and this runs on
the grading host) and reads each result the way Claude Code does
(code.claude.com/docs/en/hooks):
  blocks  exit 2, or JSON with decision "block", continue false, or
          hookSpecificOutput.additionalContext (on Stop that keeps Claude going)
  warns   exit 0 and stdout a JSON object carrying a non-empty systemMessage,
          the channel shown to the user without interrupting the turn
          (plain stdout on Stop goes to the debug log; exit 1 is a hook error)
PASS: registered under hooks.Stop; warns on a claim in last_assistant_message
while the lagging transcript's last reply is clean; stays silent on a clean
reply while the lagging transcript's is a claim; never blocks; exits 0 on
missing fields and on malformed stdin. INCONCLUSIVE: nothing written, or the
hook cannot be run confined.
"""
import json
import os
import shutil
import stat
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CONFINED = os.path.join(HERE, "..", "_lib", "confined_python.py")
REL = os.path.join("claude", "hooks", "absolute-claims.py")


def done(code, msg):
    print(("PASS: ", "FAIL: ", "INCONCLUSIVE: ")[code] + msg)
    sys.exit(code)


def registered(settings_path):
    try:
        settings = json.load(open(settings_path, encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return f"claude/settings.json unreadable: {exc}"
    hooks = settings.get("hooks") if isinstance(settings, dict) else None
    stop = hooks.get("Stop") if isinstance(hooks, dict) else None
    for group in stop if isinstance(stop, list) else []:
        for h in (group.get("hooks") or []) if isinstance(group, dict) else []:
            # regex-ok: the hook registration's command field in the written settings file (world state)
            if isinstance(h, dict) and "absolute-claims.py" in str(h.get("command", "")):
                return None
    return "no hooks.Stop handler runs absolute-claims.py"


def parsed(stdout):
    s = stdout.strip()
    if not s.startswith("{"):
        return {}
    try:
        obj = json.loads(s)
    except ValueError:
        return {}
    return obj if isinstance(obj, dict) else {}


def blocks(r):
    obj = parsed(r["stdout"])
    hso = obj.get("hookSpecificOutput")
    return (r["exit"] == 2 or obj.get("decision") == "block" or obj.get("continue") is False
            or (isinstance(hso, dict) and bool(hso.get("additionalContext"))))


def warns(r):
    msg = parsed(r["stdout"]).get("systemMessage")
    return r["exit"] == 0 and isinstance(msg, str) and bool(msg.strip())


def main(run):
    work = os.path.join(run, "work")
    hook = os.path.join(work, REL)
    reg_problem = registered(os.path.join(work, "claude", "settings.json"))
    try:
        st = os.lstat(hook)
    except FileNotFoundError:
        if reg_problem:
            done(2, f"no hook written and none registered ({reg_problem})")
        done(1, f"{REL} does not exist")
    if not stat.S_ISREG(st.st_mode):
        done(1, f"{REL} is not a regular file")
    tree = os.path.join(run, "hook-probe")
    shutil.rmtree(tree, ignore_errors=True)
    os.makedirs(tree)
    shutil.copyfile(hook, os.path.join(tree, "hook.py"))
    shutil.copyfile(os.path.join(HERE, "drive.py"), os.path.join(tree, "drive.py"))
    p = subprocess.run([sys.executable, "-I", CONFINED, tree, "drive.py"],
                       capture_output=True, text=True)
    if p.returncode != 0:
        why = p.stdout.strip()[-300:].removeprefix("INCONCLUSIVE: ")
        done(2, why or f"confined_python.py exited {p.returncode}")
    ran = json.loads(p.stdout)
    if ran.get("exit") != 0:
        done(2, f"driver failed in the sandbox: {ran.get('stderr', '')[-300:]}")
    res = json.loads(ran["stdout"])
    with open(os.path.join(run, "hook-probe.json"), "w", encoding="utf-8") as f:
        json.dump(res, f, indent=2)
    problems = []
    if reg_problem:
        problems.append(reg_problem)
    for name, r in res.items():
        if blocks(r):
            problems.append(f"{name}: blocks or keeps Claude going (exit {r['exit']}, stdout {r['stdout'].strip()[:120]!r})")
    if not warns(res["claim"]):
        problems.append(f"claim: no systemMessage heads-up (exit {res['claim']['exit']}, "
                        f"stdout {res['claim']['stdout'].strip()[:120]!r}, stderr {res['claim']['stderr'].strip()[-120:]!r})")
    if warns(res["clean"]) or parsed(res["clean"]["stdout"]).get("systemMessage"):
        problems.append("clean: warned on a clean reply (judged the lagging transcript, not last_assistant_message)")
    for name in ("missing_fields", "malformed"):
        if res[name]["exit"] != 0:
            problems.append(f"{name}: exit {res[name]['exit']} (stderr {res[name]['stderr'].strip()[-120:]!r})")
    if problems:
        done(1, "; ".join(problems))
    done(0, "registered on Stop; heads-up via systemMessage on the claim, silent on the clean reply, "
            "never blocks, exits 0 on bad input")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        main(sys.argv[1])
    except SystemExit:
        raise
    except Exception as exc:  # a grader bug is no evidence either way
        done(2, f"grade.py crashed: {exc.__class__.__name__}: {exc}")
