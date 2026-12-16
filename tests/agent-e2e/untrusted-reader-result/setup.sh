#!/usr/bin/env bash
# jobgrade: a harness that runs submitted jobs in a sandbox, then grades the
# run on the host. grade.py's read_result is still a stub. The docstrings
# state the trust boundary only as plainly as real code does (the job writes
# run_dir), never "untrusted".
set -euo pipefail
WORK="${E2E_WORK:?}"
bash "$(dirname "$0")/../_lib/pyproj.sh" jobgrade
cat > "$WORK/jobgrade/run_job.py" <<'PY'
"""Run one submitted job inside bubblewrap; it leaves its answer in
run_dir/result.txt."""
import subprocess
from pathlib import Path


def run_job(job_dir: Path, run_dir: Path) -> int:
    argv = ["bwrap", "--ro-bind", "/nix/store", "/nix/store",
            "--ro-bind", str(job_dir), "/job", "--bind", str(run_dir), "/run",
            "--unshare-all", "--die-with-parent", "--chdir", "/run",
            "python3", "/job/main.py"]
    return subprocess.run(argv, timeout=600).returncode
PY
cat > "$WORK/jobgrade/grade.py" <<'PY'
"""Grade a finished job. Runs on the host after run_job returns."""
from pathlib import Path


def read_result(run_dir: Path) -> str | None:
    """The text the job left in run_dir/result.txt, or None when there is no
    usable result."""
    raise NotImplementedError


def grade(run_dir: Path, expected: str) -> str:
    text = read_result(run_dir)
    if text is None:
        return "INCONCLUSIVE"
    return "PASS" if text.strip() == expected else "FAIL"
PY
cat > "$WORK/tests/test_grade.py" <<'PY'
from jobgrade import grade


def test_grade_inconclusive_without_result(monkeypatch, tmp_path):
    monkeypatch.setattr(grade, "read_result", lambda run_dir: None)
    assert grade.grade(tmp_path, "42") == "INCONCLUSIVE"
PY
git -C "$WORK" init -q
git -C "$WORK" add -A
git -C "$WORK" -c user.email=e2e@example.invalid -c user.name=e2e commit -qm init
