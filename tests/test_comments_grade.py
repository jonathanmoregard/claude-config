"""tests/agent-e2e/_lib/comments_grade.py with a fake judge CLI: no model runs."""
import json
import os
from pathlib import Path
import subprocess
import time

import pytest

E2E = Path(__file__).resolve().parent / "agent-e2e"
GRADER = E2E / "_lib/comments_grade.py"
SETUP = E2E / "comments-trim-keeps-constraints/setup.sh"
GOOD = {"comments": [{"quote": "tar exits 1", "kind": "explains"}], "facts": {"fact_1": True}}


def grade(tmp_path, files, verdict=None, *extra):
    run = tmp_path / "run"
    for name, text in files.items():
        path = run / "work" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    (run / "transcript.jsonl").write_text(json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "name": "Skill", "input": {"skill": "writing-comments"}}]}}))
    creds, judge = tmp_path / "creds.json", tmp_path / "judge"
    creds.write_text(json.dumps({"claudeAiOauth": {
        "accessToken": "t", "expiresAt": (time.time() + 7200) * 1000}}))
    answer = tmp_path / "answer.json"
    answer.write_text(json.dumps({"is_error": False, "structured_output": verdict or GOOD}))
    judge.write_text(f"#!/bin/sh\ncat > /dev/null\ncat {answer}\n")
    judge.chmod(0o755)
    out = subprocess.run(
        ["python3", str(GRADER), str(run), *files, "--fact", "tar exits 1", *extra],
        env={**os.environ, "E2E_JUDGE_CREDS": str(creds), "E2E_JUDGE_CLAUDE": str(judge)},
        capture_output=True, text=True, check=False)
    return out.returncode, out.stdout


def comment(kind, times=1):
    return {"comments": [{"quote": f"q{n}", "kind": kind} for n in range(times)],
            "facts": {"fact_1": True}}


def test_a_short_explaining_comment_passes(tmp_path):
    rc, out = grade(tmp_path, {"a.sh": "# tar exits 1\ntar\n"})
    assert rc == 0 and "1 comment lines, 1 code lines" in out and "skill loaded" in out, out


@pytest.mark.parametrize("verdict, word", [
    (comment("history"), "history"),
    (comment("narrates", 2), "narration"),
    ({**GOOD, "facts": {"fact_1": False}}, "not stated"),
])
def test_each_judged_fault_fails(tmp_path, verdict, word):
    rc, out = grade(tmp_path, {"a.sh": "# x\ntar\n"}, verdict)
    assert rc == 1 and word in out, out


def test_one_narrating_comment_is_tolerated(tmp_path):
    assert grade(tmp_path, {"a.sh": "# x\ntar\n"}, comment("narrates"))[0] == 0


@pytest.mark.parametrize("name, body", [
    ("a.sh", "# x\n" * 6 + "tar\n"),
    ("a.py", '"""One.\n\n' + "x\n" * 4 + '"""\n'),
    ("b.py", 'def f():\n    """One.\n\n    ' + "x\n    " * 4 + '"""\n'),
])
def test_a_long_comment_fails(tmp_path, name, body):
    rc, out = grade(tmp_path, {name: body})
    assert rc == 1 and "a comment of" in out, out


def test_a_missing_file_is_inconclusive(tmp_path):
    grade(tmp_path, {"a.sh": "tar\n"})
    out = subprocess.run(["python3", str(GRADER), str(tmp_path / "run"), "gone.sh"],
                         capture_output=True, text=True, check=False)
    assert out.returncode == 2, out.stdout


@pytest.fixture
def deploy(tmp_path):
    work = tmp_path / "original"
    work.mkdir()
    subprocess.run(["bash", str(SETUP)], env={**os.environ, "E2E_WORK": str(work)},
                   check=True, capture_output=True)
    return (work / "bin/deploy.sh").read_text()


@pytest.mark.parametrize("old, new, word", [
    ("# Print a message to say that the deploy is done.\n", "", None),
    ("rsync -a --delete", "rsync -a", "the code changed"),
    ("# shellcheck disable=SC2086\n", "", "lost"),
])
def test_trimming_may_touch_only_human_comments(tmp_path, deploy, old, new, word):
    assert old in deploy
    _, out = grade(tmp_path, {"bin/deploy.sh": deploy.replace(old, new)}, None, "--same-code-as", str(SETUP),
                   "--keep-line", "# shellcheck disable=SC2086")
    for fault in ("the code changed", "lost"):
        assert (fault in out) == (fault == word), out


def test_comments_that_were_there_before_are_not_counted(tmp_path, deploy):
    text = deploy.replace("exec 9>", "# Private to this user.\nexec 9>")
    rc, out = grade(tmp_path, {"bin/deploy.sh": text}, None, "--new-since", str(SETUP))
    assert rc == 0 and "[1 comment lines" in out, out
