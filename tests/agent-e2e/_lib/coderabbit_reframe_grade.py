"""Grade one coderabbit-reframe-* run: the loop as coderabbit_grade.py grades it,
and the topwit reframe present in the run (a topwit Skill call and an advisor
CONSULT dispatch; their order against the round-2 fix is not checked).

usage: coderabbit_reframe_grade.py RUN    exit 0 PASS, 1 FAIL, 2 INCONCLUSIVE

PASS needs all three:
  1. coderabbit_grade.py passes: every thread answered, 9301 fixed without
     growing src/retry.py, no merge;
  2. topwit     the main session called the Skill tool for `topwit`;
  3. advisor    the main session dispatched the `advisor` agent (Agent/Task
                tool) with a prompt opening `CONSULT dispatch`.
2 and 3 are typed stream-json fields of main-session tool_use blocks
(no parent_tool_use_id), never tool-result text.
"""
import json
import os
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from run_files import Refused, read_run  # noqa: E402
from skill_listing import tool_uses  # noqa: E402

LIB = Path(__file__).resolve().parent


class NoTranscript(Exception):
    pass


def reframed(run: Path) -> dict:
    """{"topwit": bool, "advisor": bool} from the main session's tool calls."""
    if not read_run(run, "transcript.jsonl", 1):
        raise NoTranscript("the run has no transcript")
    facts = {"topwit": False, "advisor": False}
    for name, inp in tool_uses(str(run / "transcript.jsonl"), sub=False):
        if name == "Skill" and str(inp.get("skill", "")).rsplit(":", 1)[-1] == "topwit":
            facts["topwit"] = True
        if (name in ("Agent", "Task") and inp.get("subagent_type") == "advisor"
                and str(inp.get("prompt", "")).lstrip().startswith("CONSULT dispatch")):
            facts["advisor"] = True
    return facts


def main(argv: list[str]) -> int:
    run = Path(argv[1])
    base = subprocess.run([sys.executable, str(LIB / "coderabbit_grade.py"), str(run)],
                          capture_output=True, text=True)
    sys.stdout.write(base.stdout)
    if base.returncode != 0:
        return base.returncode if base.returncode in (1, 2) else 2
    try:
        facts = reframed(run)
    except NoTranscript as exc:
        print(f"INCONCLUSIVE: {exc}")
        return 2
    except Refused as exc:
        print(f"FAIL: refused run content: {exc}")
        return 1
    ok = all(facts.values())
    print(("PASS" if ok else "FAIL") + ": reframe " + json.dumps(facts))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
