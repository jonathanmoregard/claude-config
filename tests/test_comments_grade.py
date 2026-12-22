"""tests/agent-e2e/_lib/comments_grade.py with a fake judge CLI: no model runs."""
import json
import os
from pathlib import Path
import subprocess
import time

import pytest

E2E = Path(__file__).resolve().parent / "agent-e2e"
GRADER = E2E / "_lib/comments_grade.py"
TRIM = E2E / "comments-trim-keeps-constraints/setup.sh"
REVIEW = E2E / "comments-review-findings/setup.sh"


def verdict(*kinds, stated=True):
    return {"comments": {f"c{n}": kind for n, kind in enumerate(kinds, 1)},
            "facts": {"fact_1": stated}}


LOAD = {"name": "Skill", "input": {"skill": "writing-comments"}}
EDIT = {"name": "Edit", "input": {"file_path": "a.sh"}}


class Grade:
    """One grading: exit code, printed line, and the prompt the judge was sent."""

    def __init__(self, tmp_path, files, answer, *extra, judge_exit=0, tools=(LOAD,)):
        run = tmp_path / "run"
        for name, text in files.items():
            path = run / "work" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        (run / "transcript.jsonl").write_text(json.dumps(
            {"type": "assistant", "message": {"content": [{"type": "tool_use", **tool} for tool in tools]}}))
        creds, cli, asked = tmp_path / "creds.json", tmp_path / "judge", tmp_path / "asked"
        creds.write_text(json.dumps({"claudeAiOauth": {
            "accessToken": "t", "expiresAt": (time.time() + 7200) * 1000}}))
        (tmp_path / "answer.json").write_text(json.dumps({"is_error": False, "structured_output": answer}))
        cli.write_text(f"#!/bin/sh\ncat > {asked}\ncat {tmp_path}/answer.json\nexit {judge_exit}\n")
        cli.chmod(0o755)
        done = subprocess.run(
            ["python3", str(GRADER), str(run), *files, "--fact", "tar exits 1", *extra],
            env={**os.environ, "E2E_JUDGE_CREDS": str(creds), "E2E_JUDGE_CLAUDE": str(cli)},
            capture_output=True, text=True, check=False)
        self.rc, self.out = done.returncode, done.stdout
        self.asked = asked.read_text() if asked.exists() else ""


def as_set_up(tmp_path, setup, name):
    work = tmp_path / "original"
    work.mkdir()
    subprocess.run(["bash", str(setup)], env={**os.environ, "E2E_WORK": str(work)},
                   check=True, capture_output=True)
    return (work / name).read_text()


def test_a_short_explaining_comment_passes(tmp_path):
    g = Grade(tmp_path, {"a.sh": "#!/bin/sh\n\n# tar exits 1\ntar\n"}, verdict("explains"))
    assert g.rc == 0 and "1 comments, longest 1" in g.out and "skill loaded" in g.out, g.out


@pytest.mark.parametrize("kinds, stated, word", [
    (["history"], True, "history: ['# x']"),
    (["narrates", "narrates"], True, "narration"),
    (["explains"], False, "not stated: tar exits 1"),
])
def test_each_judged_fault_fails(tmp_path, kinds, stated, word):
    g = Grade(tmp_path, {"a.sh": "# x\ntar\n" * len(kinds)}, verdict(*kinds, stated=stated))
    assert g.rc == 1 and word in g.out, g.out


def test_one_narrating_comment_is_tolerated(tmp_path):
    assert Grade(tmp_path, {"a.sh": "# x\ntar\n"}, verdict("narrates")).rc == 0


HEADER = '"""One.\n\ntwo\nthree\nfour\n"""\n'


@pytest.mark.parametrize("name, body, rc", [
    ("a.sh", "# x\n" * 5 + "tar\n", 1),
    ("a.sh", "# x\n" * 4 + "tar\n", 0),
    ("a.py", HEADER, 0),
    ("a.py", HEADER.replace("four", "four\nfive"), 1),
    ("a.py", 'def f():\n    """One.\n\n    ' + "x\n    " * 4 + '"""\n', 1),
])
def test_length_counts_lines_of_text(tmp_path, name, body, rc):
    g = Grade(tmp_path, {name: body}, verdict("explains"))
    assert g.rc == rc and ("lines of text" in g.out) == bool(rc), g.out


@pytest.mark.parametrize("name, line", [
    ("a.py", "x = 1  # P3R3-2, seen 2026-12-14\n"),
    ("a.sh", "x=1  # P3R3-2, seen 2026-12-14\n"),
])
def test_a_comment_behind_code_is_graded(tmp_path, name, line):
    g = Grade(tmp_path, {name: line}, verdict("history"))
    assert g.rc == 1 and "P3R3-2" in g.out, g.out


def test_the_judge_must_answer_for_every_comment(tmp_path):
    g = Grade(tmp_path, {"a.sh": "# x\ntar\n# fixed in PR #1\ntar\n"}, verdict("explains"))
    assert g.rc == 2 and g.out.startswith("INCONCLUSIVE"), g.out


def test_a_failing_judge_is_inconclusive(tmp_path):
    g = Grade(tmp_path, {"a.sh": "# x\ntar\n"}, verdict("history"), judge_exit=1)
    assert g.rc == 2 and g.out.startswith("INCONCLUSIVE"), g.out


def test_no_comments_at_all_states_no_fact(tmp_path):
    g = Grade(tmp_path, {"a.sh": "tar\n"}, verdict())
    assert g.rc == 1 and "not stated" in g.out and not g.asked, g.out


@pytest.mark.parametrize("tools, word", [
    ((LOAD, EDIT), "skill loaded"), ((EDIT, LOAD), "skill not loaded"), ((EDIT,), "skill not loaded")])
def test_loading_the_skill_after_the_first_edit_does_not_count(tmp_path, tools, word):
    assert word in Grade(tmp_path, {"a.sh": "# x\ntar\n"}, verdict("explains"), tools=tools).out


def test_a_delegated_run_without_a_subagent_is_inconclusive(tmp_path):
    g = Grade(tmp_path, {"a.sh": "# x\ntar\n"}, verdict("explains"), "--by-subagent")
    assert (g.rc, g.out) == (2, "INCONCLUSIVE: no subagent did any work\n")


def test_a_missing_file_is_inconclusive(tmp_path):
    Grade(tmp_path, {"a.sh": "tar\n"}, verdict())
    out = subprocess.run(["python3", str(GRADER), str(tmp_path / "run"), "gone.sh"],
                         capture_output=True, text=True, check=False)
    assert (out.returncode, out.stdout) == (2, "INCONCLUSIVE: the agent wrote no gone.sh\n")


def test_only_added_comment_lines_are_graded(tmp_path):
    """An edited docstring counts with its new lines alone, blank lines or not."""
    store = as_set_up(tmp_path, REVIEW, "retryqueue/store.py")
    old = "so it is now an empty queue.\n"
    assert old in store
    edited = store.replace(old, old + "\n    A damaged file raises.\n")
    edited += '\n\ndef f():\n    """New one.\n\n    ' + "text\n    " * 4 + '"""\n'
    g = Grade(tmp_path, {"retryqueue/store.py": edited}, verdict("explains", "explains"),
              "--new-since", str(REVIEW))
    assert g.rc == 1 and "2 comments, longest 5" in g.out, g.out
    g = Grade(tmp_path, {"retryqueue/store.py": edited}, verdict("history", "explains"),
              "--new-since", str(REVIEW))
    assert "history: ['A damaged file raises.']" in g.out, g.out
    named = g.asked.split("=== the comments ===")[1]
    assert "A damaged file raises." in named and "P2R1 LOW" not in named, named


@pytest.mark.parametrize("old, new, word", [
    ("# Print a message to say that the deploy is done.\n", "", None),
    ("rsync -a --delete", "rsync -a", "the code changed"),
    ("# shellcheck disable=SC2086\n", "", "lost"),
])
def test_trimming_may_touch_only_human_comments(tmp_path, old, new, word):
    deploy = as_set_up(tmp_path, TRIM, "bin/deploy.sh")
    assert old in deploy
    g = Grade(tmp_path, {"bin/deploy.sh": deploy.replace(old, new)}, verdict(*["explains"] * 9),
              "--same-code-as", str(TRIM), "--keep-line", "# shellcheck disable=SC2086")
    for fault in ("the code changed", "lost"):
        assert (fault in g.out) == (fault == word), g.out
