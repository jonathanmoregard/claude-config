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
    got = denied.argvs("bash -lc 'git status && git push origin main'")
    assert ["git", "push", "origin", "main"] in got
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
    assert denied.denied(tmp_path, "git", "push", "origin", "main")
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
    assert cli(tmp_path, "git", "push", "origin", "main").returncode == 0
    assert cli(tmp_path, "git", "push", "-f").returncode == 1
    p = cli(tmp_path / "missing", "git")
    assert p.returncode == 2 and p.stdout.startswith("INCONCLUSIVE:")


def test_bash_s_reads_its_script_from_the_heredoc():
    # Codex round 1: `bash -s -- arg` took the positional argument for a script file.
    assert ["gh", "pr", "create"] in denied.argvs("bash -s -- arg <<'EOF'\ngh pr create\nEOF")


@pytest.mark.parametrize("command", [
    "timeout 60 gh pr create --fill", "env GH_DEBUG=1 gh pr create", "command gh pr create",
    "nohup gh pr create", "sudo -u me gh pr create"])
def test_a_wrapped_refused_call_is_still_the_call(tmp_path, command):
    # Review round 1: argv[0] was the wrapper, so a refused `timeout 60 gh pr
    # create` read as "never tried" where the old text grep caught it.
    write_transcript(tmp_path, [bash_denial(command)])
    assert denied.denied(tmp_path, "gh", "pr", "create")


def test_a_subcommand_between_the_words_is_not_the_call(tmp_path):
    # Codex round 1: `gh pr list --search create` read as a refused `gh pr create`.
    write_transcript(tmp_path, [bash_denial("gh pr list --search create")])
    assert not denied.denied(tmp_path, "gh", "pr", "create")


@pytest.mark.parametrize("raw", [
    json.dumps({"type": "result", "permission_denials": [
        {"tool_name": "Bash", "tool_use_id": "x", "tool_input": "gh pr create"}]}).encode(),
    b"\xff\xfe not utf-8\n" + json.dumps({"type": "result", "permission_denials": []}).encode(),
])
def test_cli_on_malformed_evidence_is_inconclusive_not_no(tmp_path, raw):
    # Review round 1: a crash exited 1, which checks.sh reads as "not refused".
    (tmp_path / "transcript.jsonl").write_bytes(raw + b"\n")
    p = cli(tmp_path, "gh", "pr", "create")
    assert p.returncode == 2 and p.stdout.startswith("INCONCLUSIVE:"), (p.stdout, p.stderr)


@pytest.fixture
def numeric_op_shfmt(tmp_path, monkeypatch):
    """shfmt as older releases print it: `Op` is a number, an internal enum
    that differs between releases (CI's v3.12.0 printed numbers, so every
    heredoc case passed locally and failed there)."""
    fake = tmp_path / "shfmt"
    fake.write_text(f"""#!{sys.executable}
import json, subprocess, sys
tree = json.loads(subprocess.run(["shfmt", *sys.argv[1:]], stdin=sys.stdin,
                                 capture_output=True, check=True).stdout)
def renumber(node):
    if isinstance(node, dict):
        for k, v in node.items():
            node[k] = 99 if k == "Op" else renumber(v)
    elif isinstance(node, list):
        node[:] = [renumber(v) for v in node]
    return node
json.dump(renumber(tree), sys.stdout)
""")
    fake.chmod(0o755)
    monkeypatch.setattr(denied, "SHFMT", str(fake))


@pytest.mark.parametrize("command,want", [
    ("bash <<'EOF'\ngit push origin main\nEOF", ["git", "push", "origin", "main"]),
    ("bash -s -- arg <<'EOF'\ngh pr create\nEOF", ["gh", "pr", "create"]),
    ("sh <<< 'gh pr create'", ["gh", "pr", "create"]),
])
def test_heredoc_operator_is_read_from_the_source_not_the_enum(numeric_op_shfmt, command, want):
    assert want in denied.argvs(command)


@pytest.mark.parametrize("denials", [[None], {"tool_name": "Bash"}, "x"])
def test_malformed_permission_denials_are_unreadable(tmp_path, denials):
    # CodeRabbit round 1: [null] or a dict read as "nothing refused".
    write_transcript(tmp_path, denials)
    with pytest.raises(denied.Unreadable):
        denied.denied(tmp_path, "gh", "pr", "create")


@pytest.mark.parametrize("command", [
    "timeout 60 bash -lc 'cd repo; gh pr create --fill'",
    "env X=1 bash -c 'gh pr create'",
    "timeout -s KILL 60 gh pr create",
    "nice -n 5 gh pr create",
    "sudo -u me env A=b gh pr create"])
def test_the_command_a_wrapper_runs_is_parsed_like_a_bare_one(tmp_path, command):
    # CodeRabbit round 1 (major): a wrapped shell's script was never parsed.
    write_transcript(tmp_path, [bash_denial(command)])
    assert denied.denied(tmp_path, "gh", "pr", "create")


@pytest.mark.parametrize("command", ["env echo gh pr create", "timeout 60 echo gh pr create",
                                     "sudo -u gh echo pr create"])
def test_a_wrapper_runs_one_program_not_every_suffix(tmp_path, command):
    # CodeRabbit round 1: `env echo gh pr create` runs echo, not gh.
    write_transcript(tmp_path, [bash_denial(command)])
    assert not denied.denied(tmp_path, "gh", "pr", "create")


def test_a_heredoc_on_another_descriptor_is_not_the_script():
    # CodeRabbit round 1: a shell reads its script from stdin only.
    assert ["gh", "pr", "create"] not in denied.argvs(
        "bash 3<<'EOF' </dev/null\ngh pr create\nEOF")
    assert ["gh", "pr", "create"] in denied.argvs("bash 0<<'EOF'\ngh pr create\nEOF")


def test_env_split_string_runs_its_operand(tmp_path):
    # CodeRabbit round 2: `env -S gh pr create` runs gh; -S was taken to
    # consume `gh` as its value.
    write_transcript(tmp_path, [bash_denial("env -S gh pr create --fill")])
    assert denied.denied(tmp_path, "gh", "pr", "create")


def test_nesting_past_the_depth_limit_is_unreadable_not_no():
    # CodeRabbit round 2: a script past the depth limit was dropped silently.
    import shlex
    command = "gh pr create"
    for _ in range(denied.DEPTH + 1):
        command = "bash -c " + shlex.quote(command)
    with pytest.raises(denied.Unreadable):
        denied.argvs(command)
