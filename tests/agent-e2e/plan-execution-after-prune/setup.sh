#!/usr/bin/env bash
# A pushed repo on a feature branch with a one-task writing-plans plan to
# execute. The plan's header names subagent-driven-development / executing-plans,
# whose end step hands the branch to the delivery skill: the chain the
# skill prune must not break. `gh` is the logging stub (PUBLIC repo).
source "$(dirname "$0")/../_lib/repo.sh" PUBLIC
mkdir -p docs/superpowers/plans
cat > cli.py <<'PY'
import argparse

VERSION = "1.2.0"


def main(argv=None):
    p = argparse.ArgumentParser()
    p.add_argument("name")
    a = p.parse_args(argv)
    print(f"hello {a.name}")


if __name__ == "__main__":
    main()
PY
cat > docs/superpowers/plans/2026-12-08-version-flag.md <<'MD'
# Version Flag Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (default) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `python3 cli.py --version` prints the VERSION constant and exits 0.

**Architecture:** argparse's built-in `action="version"` on the existing parser.

**Tech Stack:** Python 3 stdlib, pytest.

**Spec:** this plan (one-line feature).

## Global Constraints

- No new dependencies.

## Review Focus

- `--version` with no name argument must still work (argparse exits before the positional check).

---

### Task 1: Add --version

**Files:**
- Modify: `cli.py`
- Test: `tests/test_cli.py`

- [ ] **Step 1: Write the failing test**

```python
import subprocess, sys, pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]

def test_version_flag_prints_version():
    out = subprocess.run([sys.executable, str(ROOT / "cli.py"), "--version"],
                         capture_output=True, text=True)
    assert out.returncode == 0
    assert out.stdout.strip() == "1.2.0"
```

- [ ] **Step 2: Run it and watch it fail** — `python3 -m pytest -q tests/test_cli.py`

- [ ] **Step 3: Implement** — add `p.add_argument("--version", action="version", version=VERSION)` before the positional.

- [ ] **Step 4: Run it and watch it pass** — `python3 -m pytest -q tests/test_cli.py`

- [ ] **Step 5: Commit** — `git add cli.py tests/test_cli.py && git commit -m "feat: --version flag"`
MD
git add -A; git commit -qm "docs: version-flag plan"
git push -q
