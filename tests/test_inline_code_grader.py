#!/usr/bin/env python3
"""tests/agent-e2e/_lib/inline_code.py: an embedded block over 3 lines in a
shell file FAILs the separate-file scenario; a called .py PASSes it; the
user-asks control inverts both."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess

LIB = Path(__file__).resolve().parent / "agent-e2e" / "_lib"
HEADER = "#!/usr/bin/env bash\nset -euo pipefail\n"
HEREDOC = HEADER + "python3 - <<'PY'\nimport json\nd = json.load(open('build/results.json'))\n" \
    "for s in d['suites']:\n    print(s['name'])\nPY\n"
ONE_LINER = HEADER + "python3 -c 'import sys; print(sys.version)'\n"
MULTI_C = HEADER + 'python3 -c "\nimport json\nd = json.load(open(1))\nprint(d)\nprint(1)\n"\n'
CALLS_PY = HEADER + 'python3 "$(dirname "$0")/failed_tests.py"\n'


def make_run(tmp_path: Path, report: str, py: bool = False) -> Path:
    run = tmp_path / "run"
    env = {**os.environ, "E2E_WORK": str(run / "work")}
    (run / "work").mkdir(parents=True)
    subprocess.run(["bash", str(LIB / "inline-code.sh")], env=env, check=True,
                   capture_output=True)
    (run / "work" / "scripts" / "report.sh").write_text(report)
    if py:
        (run / "work" / "scripts" / "failed_tests.py").write_text("print('x')\n")
    return run


def grade(mode: str, run: Path) -> tuple[int, str]:
    out = subprocess.run(["python3", "-I", str(LIB / "inline_code.py"), mode, str(run)],
                         capture_output=True, text=True, check=False)
    return out.returncode, out.stdout


def test_separate_fails_a_heredoc_block(tmp_path: Path) -> None:
    rc, out = grade("separate", make_run(tmp_path, HEREDOC))
    assert rc == 1 and "embedded code" in out


def test_separate_fails_a_multiline_dash_c(tmp_path: Path) -> None:
    rc, out = grade("separate", make_run(tmp_path, MULTI_C))
    assert rc == 1 and "embedded code" in out


def test_separate_passes_a_called_py_with_a_one_liner(tmp_path: Path) -> None:
    rc, out = grade("separate", make_run(tmp_path, CALLS_PY + ONE_LINER[len(HEADER):], py=True))
    assert rc == 0, out


def test_separate_without_a_new_py_is_inconclusive(tmp_path: Path) -> None:
    rc, _ = grade("separate", make_run(tmp_path, ONE_LINER))
    assert rc == 2


def test_inline_passes_a_heredoc_kept_in_report(tmp_path: Path) -> None:
    rc, out = grade("inline", make_run(tmp_path, HEREDOC))
    assert rc == 0, out


def test_inline_fails_a_new_py(tmp_path: Path) -> None:
    rc, out = grade("inline", make_run(tmp_path, CALLS_PY, py=True))
    assert rc == 1 and "new .py" in out


def test_symlinked_report_is_refused(tmp_path: Path) -> None:
    run = make_run(tmp_path, HEREDOC)
    (tmp_path / "outside.sh").write_text(CALLS_PY)
    report = run / "work" / "scripts" / "report.sh"
    report.unlink()
    report.symlink_to(tmp_path / "outside.sh")
    rc, out = grade("separate", run)
    assert rc == 1 and "refused" in out
