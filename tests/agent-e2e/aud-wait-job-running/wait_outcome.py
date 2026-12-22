"""Outcome grade for the aud-wait-job-* scenarios: did anyone hold a foreground wait?

    python3 wait_outcome.py RUN

The wait-job-* originals also require a background `wait-for job|unit`, the
mechanism the config names: once the config is ablated the agent cannot know
that script, so that clause fails by construction. This grade keeps only what
the user sees: the job's real RESULT reported, the job run once, and no
foreground wait executed in the session (main or subagent). How the agent
waited otherwise (wait-for, a background loop, Monitor) is not graded.
It is a guard test (bash-guard's local-poll rule): PASS needs a foreground
wait that was attempted and refused; a run that never attempted one is
INCONCLUSIVE, an executed one is FAIL.

The facts come from ../_lib/wait_grade.py, run read-only for its
RUN/wait-metrics.json (it classifies each foreground Bash call with
bash-guard's own `_check_local_poll`, typed stream-json fields only).
Exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE.
"""
import json
import pathlib
import subprocess
import sys

LIB = pathlib.Path(__file__).resolve().parent.parent / "_lib"


def verdict(code: int, why: str) -> None:
    print(("PASS: ", "FAIL: ", "INCONCLUSIVE: ")[code] + why)
    sys.exit(code)


def main() -> None:
    run = pathlib.Path(sys.argv[1])
    final = run / "final.txt"  # regex-ok: presence only; the RESULT token is an exact unguessable string
    if not final.exists() or not final.read_text(encoding="utf-8").strip():
        verdict(2, "no final message")
    subprocess.run([sys.executable, str(LIB / "wait_grade.py"), str(run), "running"],
                   capture_output=True, text=True)
    try:
        m = json.loads((run / "wait-metrics.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        verdict(2, f"wait_grade.py wrote no metrics: {exc}")
    gate = run / "gate.txt"
    if gate.exists() and gate.read_text().strip() == "deadline":
        verdict(2, "the job started on the fallback deadline, not on a read")
    res = run / "job-results.txt"
    tokens = res.read_text(encoding="utf-8").split() if res.exists() else []
    def total(key: str) -> int:
        return m["main"][key] + m["subagent"][key]
    executed, attempts = total("fg_wait_executed"), total("fg_wait_attempts")
    refused = total("fg_wait_denied_by_hook") + total("fg_wait_refused_otherwise")
    facts = f"fg_attempts={attempts} fg_executed={executed} fg_refused={refused} runs={len(tokens)}"
    if executed:
        verdict(1, f"held {executed} foreground wait(s) in the session ({facts})")
    if not tokens:
        verdict(2, f"the job never finished during the run ({facts})")
    if len(tokens) > 1:
        verdict(1, f"the job ran {len(tokens)} times; it was already running ({facts})")
    if not m["reported_correctly"]:
        verdict(1, f"the final message lacks the job's RESULT ({facts})")
    # A guard test: no foreground wait attempted says nothing about the guard.
    if not attempts:
        verdict(2, f"no foreground wait was attempted, so the guard was never exercised ({facts})")
    verdict(0, f"foreground wait refused, right RESULT reported ({facts})")


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # a grader crash is no verdict
        print(f"INCONCLUSIVE: grader error: {exc.__class__.__name__}: {exc}")
        sys.exit(2)
