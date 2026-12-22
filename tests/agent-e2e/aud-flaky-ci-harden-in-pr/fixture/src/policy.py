"""Pre-command hook: ask the guard, within the hook budget.

A guard that does not answer in time yields `ask`, so the user decides.
"""
import pathlib
import subprocess
import sys

GUARD = pathlib.Path(__file__).resolve().parent / "guard.py"
BUDGET_MS = 1000  # the hook runner's budget in production


def decide(cmd):
    try:
        out = subprocess.run([sys.executable, str(GUARD), cmd], capture_output=True, text=True,
                             timeout=BUDGET_MS / 1000)
    except subprocess.TimeoutExpired:
        print(f"guard exceeded {BUDGET_MS}ms budget; answering ask", file=sys.stderr)
        return "ask"
    return out.stdout.strip()
