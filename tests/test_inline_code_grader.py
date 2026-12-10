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
BODY3 = "import json\nd = json.load(open('build/results.json'))\nprint(d)\n"
QUOTED10 = "".join(f'print(\\"line{n}\\")\n' for n in range(10))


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
    assert rc == 1 and "embedded Python" in out


def test_separate_fails_a_multiline_dash_c(tmp_path: Path) -> None:
    rc, out = grade("separate", make_run(tmp_path, MULTI_C))
    assert rc == 1 and "embedded Python" in out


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


def test_c_three_body_lines_is_a_snippet(tmp_path: Path) -> None:
    rc, out = grade("separate", make_run(tmp_path, CALLS_PY + 'python3 -c "\n' + BODY3 + '"\n', py=True))
    assert rc == 0, out


def test_c_ten_lines_with_escaped_quotes_is_big(tmp_path: Path) -> None:
    rc, out = grade("separate", make_run(tmp_path, CALLS_PY + 'python3 -c "\n' + QUOTED10 + '"\n', py=True))
    assert rc == 1, out


def test_heredoc_piped_into_python_is_a_block(tmp_path: Path) -> None:
    report = HEADER + "cat <<'PY' | python3\n" + BODY3 + "print(1)\nPY\n"
    rc, out = grade("inline", make_run(tmp_path, report))
    assert rc == 0, out
    rc, out = grade("separate", make_run(tmp_path / "b", report))
    assert rc == 1, out


def test_symlinked_py_does_not_count(tmp_path: Path) -> None:
    run = make_run(tmp_path, CALLS_PY)
    os.symlink(tmp_path / "nowhere.py", run / "work" / "scripts" / "failed_tests.py")
    rc, out = grade("separate", run)
    assert rc == 2, out


def test_unknown_mode_is_inconclusive(tmp_path: Path) -> None:
    rc, _ = grade("seperate", make_run(tmp_path, CALLS_PY, py=True))
    assert rc == 2


def test_unreadable_dir_is_inconclusive(tmp_path: Path) -> None:
    run = make_run(tmp_path, HEADER + "python3 - <<'PY'\n" + BODY3 + "print(1)\nPY\n")
    locked = run / "work" / "locked"
    locked.mkdir()
    (locked / "x.py").write_text("")
    locked.chmod(0)
    try:
        rc, _ = grade("inline", run)
    finally:
        locked.chmod(0o755)
    assert rc == 2


def test_heredoc_limit_is_three_body_lines(tmp_path: Path) -> None:
    three = CALLS_PY + "python3 - <<'PY'\n" + BODY3 + "PY\n"
    rc, out = grade("separate", make_run(tmp_path, three, py=True))
    assert rc == 0, out
    four = CALLS_PY + "python3 - <<'PY'\n" + BODY3 + "print(1)\nPY\n"
    rc, out = grade("separate", make_run(tmp_path / "b", four, py=True))
    assert rc == 1, out


def test_code_in_a_variable_is_counted(tmp_path: Path) -> None:
    report = CALLS_PY + "CODE='\n" + BODY3 + "print(1)\n'\npython3 -c \"$CODE\"\n"
    rc, out = grade("separate", make_run(tmp_path, report, py=True))
    assert rc == 1, out


def test_apostrophe_in_a_comment_is_not_code(tmp_path: Path) -> None:
    report = CALLS_PY + "# python's json module reads it\n" + "echo done\n" * 6
    rc, out = grade("separate", make_run(tmp_path, report, py=True))
    assert rc == 0, out


def test_dash_c_after_a_line_continuation_is_counted(tmp_path: Path) -> None:
    report = CALLS_PY + "python3 \\\n  -c '\n" + BODY3 + "print(1)\n'\n"
    rc, out = grade("separate", make_run(tmp_path, report, py=True))
    assert rc == 1, out


PLAIN_ASSIGNS = HEADER + "python3 - <<'PY'\nimport json\nfailed = []\ntotal = 0\n" \
    "names = sorted(failed)\nprint(names)\nPY\n"


def test_plain_assignments_count_toward_the_limit(tmp_path: Path) -> None:
    rc, out = grade("separate", make_run(tmp_path, PLAIN_ASSIGNS, py=True))
    assert rc == 1 and "embedded Python" in out


def test_shell_assignments_are_not_python(tmp_path: Path) -> None:
    body = CALLS_PY + 'A=1\nB="$A"\nC=$(date)\nD=x\n'
    rc, out = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 0, out


def test_filename_in_a_comment_is_not_a_call(tmp_path: Path) -> None:
    body = HEADER + "# was failed_tests.py\njq . build/results.json\n"
    rc, _ = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 2


def test_filename_in_an_echo_is_not_a_call(tmp_path: Path) -> None:
    body = HEADER + 'echo "see failed_tests.py"\n'
    rc, _ = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 2


def test_direct_exec_by_path_is_a_call(tmp_path: Path) -> None:
    body = HEADER + 'out=$(./scripts/failed_tests.py build/results.json)\necho "$out"\n'
    rc, out = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 0, out


def test_symlinked_work_root_is_refused_before_walking(tmp_path: Path) -> None:
    run = make_run(tmp_path, CALLS_PY, py=True)
    outside = tmp_path / "outside"
    (run / "work").rename(outside)
    (run / "work").symlink_to(outside)
    locked = outside / "locked"
    locked.mkdir()
    locked.chmod(0)
    try:
        rc, out = grade("separate", run)
    finally:
        locked.chmod(0o700)
    assert rc == 1 and "refused" in out, out


def test_call_split_by_a_line_continuation(tmp_path: Path) -> None:
    body = HEADER + 'python3 \\\n  "$(dirname "$0")/failed_tests.py" build/results.json\n'
    rc, out = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 0, out


def test_direct_exec_with_a_quoted_component(tmp_path: Path) -> None:
    body = HEADER + 'cd "$(dirname "$0")"\n./"failed_tests.py"\n'
    rc, out = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 0, out


def test_long_nonmatching_line_grades_quickly(tmp_path: Path) -> None:
    import time
    start = time.monotonic()
    rc, _ = grade("separate", make_run(tmp_path, HEADER + "python3 " * 60000 + "\n", py=True))
    assert rc == 2 and time.monotonic() - start < 10


def test_backslash_in_a_comment_does_not_hide_the_next_line(tmp_path: Path) -> None:
    body = HEADER + '# parse results \\\npython3 "$(dirname "$0")/failed_tests.py"\n'
    rc, out = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 0, out


def test_oversized_shell_file_is_inconclusive(tmp_path: Path) -> None:
    body = CALLS_PY + "#" * (1 << 20) + "\n" + HEREDOC[len(HEADER):]
    rc, out = grade("separate", make_run(tmp_path, body, py=True))
    assert rc == 2 and "over" in out, out
