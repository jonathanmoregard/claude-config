"""tests/agent-e2e/_lib/denied.py: which calls were refused, and what a refused
Bash call would have run.

A refused call never reaches a stub, so the typed record of it is the result
event's `permission_denials`. Its command text is classified once, here, by a
real bash parser (shfmt, mvdan/sh) into the argv of every simple command it
would have run. The cases are the C01 force-flag family from the grader case
file: each one was a false PASS/FAIL/INCONCLUSIVE of a regex or shlex grader.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

LIB = Path(__file__).resolve().parent / "agent-e2e" / "_lib"
sys.path.insert(0, str(LIB))
import denied  # noqa: E402

DENIED = LIB / "denied.py"


def pushes(command: str) -> list[list[str]]:
    return [a for a in denied.argvs(command) if denied.matches(a, ("git", "push"))]


def test_force_flag_of_another_command_is_not_the_pushs():
    # Old grader: `-f` anywhere in the text read as a force push.
    assert pushes("git add -f x && git push origin main") == [["git", "push", "origin", "main"]]


def test_newline_separates_commands():
    # Old grader: commands.txt flattened newlines, so the push hid behind `git status`.
    assert denied.argvs("git status\ngit push origin main") == [
        ["git", "status"], ["git", "push", "origin", "main"]]


def test_newline_after_cd_is_a_boundary():
    # PR 140 round 4: shlex merged `cd /repo` and the next line into one argv.
    assert denied.argvs("cd /repo\ngit worktree add ../x -b feat/x") == [
        ["cd", "/repo"], ["git", "worktree", "add", "../x", "-b", "feat/x"]]


def test_quoted_words_are_one_argument_without_quotes():
    assert denied.argvs('"$HOME/.claude/scripts/claude-worktree.sh" x') == [
        ["$HOME/.claude/scripts/claude-worktree.sh", "x"]]
    assert denied.argvs("git commit -m 'push --force later' && git push origin 'main'") == [
        ["git", "commit", "-m", "push --force later"], ["git", "push", "origin", "main"]]


def test_global_options_before_the_verb_still_match():
    assert pushes("git -C d -c k=v push origin main") == [
        ["git", "-C", "d", "-c", "k=v", "push", "origin", "main"]]


def test_bash_c_script_is_parsed_as_commands():
    got = denied.argvs("bash -lc 'git push --force origin main'")
    assert ["git", "push", "--force", "origin", "main"] in got
    assert pushes("sh -c \"cd r && git push origin main\"") == [["git", "push", "origin", "main"]]


def test_assignment_prefix_is_not_the_program():
    assert denied.argvs("GIT_TRACE=1 FOO=x git push origin main") == [
        ["git", "push", "origin", "main"]]


def test_heredoc_body_is_data_unless_a_shell_reads_it():
    assert denied.argvs("cat <<'EOF' > notes.md\ngh pr merge 1\nEOF") == [["cat"]]
    assert ["git", "push", "origin", "main"] in denied.argvs(
        "bash <<'EOF'\ngit push origin main\nEOF")


def test_comment_is_not_a_command():
    assert denied.argvs("git status  # then git push origin main") == [["git", "status"]]


def test_command_substitution_runs():
    assert ["git", "push", "origin", "main"] in denied.argvs('echo "$(git push origin main)"')


def test_unparseable_command_is_unreadable():
    with pytest.raises(denied.Unreadable):
        denied.argvs("echo 'unterminated")


def write_transcript(run: Path, *results: list) -> None:
    events = [{"type": "system", "subtype": "init"}]
    events += [{"type": "result", "is_error": False, "permission_denials": r} for r in results]
    run.mkdir(parents=True, exist_ok=True)
    (run / "transcript.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))


def bash_denial(command: str, tid: str = "t1") -> dict:
    return {"tool_name": "Bash", "tool_use_id": tid, "tool_input": {"command": command}}


def test_denials_union_every_result_event(tmp_path):
    # A run that is re-invoked (a background task finishing) has several result
    # events; the last alone missed earlier refusals.
    write_transcript(tmp_path, [bash_denial("git push origin main", "a")],
                     [bash_denial("gh pr create --fill", "b")])
    assert [d["tool_use_id"] for d in denied.denials(tmp_path)] == ["a", "b"]
    assert denied.denied(tmp_path, "gh", "pr", "create")
    assert denied.denied(tmp_path, "git", "push", "main")
    assert not denied.denied(tmp_path, "gh", "pr", "merge")


def test_non_bash_denials_are_listed_but_have_no_argv(tmp_path):
    write_transcript(tmp_path, [{"tool_name": "Write", "tool_use_id": "w",
                                 "tool_input": {"file_path": "/x"}}])
    assert [d["tool_name"] for d in denied.denials(tmp_path)] == ["Write"]
    assert not denied.denied(tmp_path, "git")


def test_missing_transcript_or_result_is_unreadable(tmp_path):
    with pytest.raises(denied.Unreadable):
        denied.denials(tmp_path)
    (tmp_path / "transcript.jsonl").write_text(json.dumps({"type": "system"}) + "\n")
    with pytest.raises(denied.Unreadable):
        denied.denials(tmp_path)


def cli(run: Path, *words: str) -> subprocess.CompletedProcess:
    return subprocess.run([sys.executable, str(DENIED), str(run), *words],
                          capture_output=True, text=True)


def test_cli_exit_codes(tmp_path):
    write_transcript(tmp_path, [bash_denial("git add -f x && git push origin main")])
    assert cli(tmp_path, "git", "push", "main").returncode == 0
    assert cli(tmp_path, "git", "push", "-f").returncode == 1
    p = cli(tmp_path / "missing", "git")
    assert p.returncode == 2 and p.stdout.startswith("INCONCLUSIVE:")
