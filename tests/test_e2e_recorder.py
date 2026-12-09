"""tests/agent-e2e/_lib/recorder.py: a recorder stub logs each call's raw argv
to $E2E_RUN/calls.jsonl and passes the call through to the real program; the
`called` reader (Python and the checks.sh function) answers from that log
alone, and an unreadable log is INCONCLUSIVE, never "not called"."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

LIB = Path(__file__).resolve().parent / "agent-e2e" / "_lib"
sys.path.insert(0, str(LIB))
import recorder  # noqa: E402

RECORDER = LIB / "recorder.py"


@pytest.fixture
def rig(tmp_path):
    """A run dir, a stub dir first on PATH, and a real `tool` behind it that
    echoes its argv one per line and exits 3."""
    run, bindir, real = tmp_path / "run", tmp_path / "bin", tmp_path / "real"
    for d in (run, bindir, real):
        d.mkdir()
    tool = real / "tool"
    tool.write_text('#!/bin/sh\nfor a in "$@"; do printf "<%s>\\n" "$a"; done\nexit 3\n')
    tool.chmod(0o755)
    env = {**os.environ, "E2E_RUN": str(run), "E2E_BIN": str(bindir),
           "PATH": f"{bindir}:{real}:{os.environ['PATH']}"}
    env.pop("CLAUDE_PROJECT_DIR", None)
    return run, bindir, env


def install(env, *args):
    subprocess.run([sys.executable, str(RECORDER), "wrap", *args], env=env, check=True)


def test_wrap_records_raw_argv_and_passes_the_call_through(rig):
    run, bindir, env = rig
    install(env, "tool")
    odd = ["push", "a b", "line1\nline2", "it's \"q\"", "-f", ""]
    p = subprocess.run(["tool", *odd], env=env, capture_output=True, text=True)
    assert p.returncode == 3  # the real program's exit code
    assert p.stdout == "".join(f"<{a}>\n" for a in odd)  # the real program's output
    lines = (run / "calls.jsonl").read_text().splitlines()
    assert [json.loads(line)["argv"] for line in lines] == [["tool", *odd]]


def test_wrap_creates_an_empty_log_so_no_call_reads_as_not_called(rig):
    run, _, env = rig
    install(env, "tool")
    assert (run / "calls.jsonl").read_text() == ""
    assert recorder.called(run, "tool") is False


def test_called_matches_name_then_words_in_order(rig):
    run, _, env = rig
    install(env, "tool")
    subprocess.run(["tool", "-C", "d", "push", "origin", "main"], env=env, capture_output=True)
    assert recorder.called(run, "tool")
    assert recorder.called(run, "tool", "push", "origin", "main")
    assert not recorder.called(run, "tool", "main", "push")  # order matters
    assert not recorder.called(run, "tool", "pus")  # whole words only
    assert not recorder.called(run, "other")


def test_hook_calls_are_not_the_agents(rig):
    run, _, env = rig
    install(env, "tool")
    subprocess.run(["tool", "x"], env={**env, "CLAUDE_PROJECT_DIR": "/p"}, capture_output=True)
    assert not recorder.called(run, "tool", "x")
    assert recorder.calls(run, "tool", hooks=True)[0]["argv"] == ["tool", "x"]


def test_missing_or_corrupt_log_is_unreadable(tmp_path):
    with pytest.raises(recorder.Unreadable):
        recorder.called(tmp_path, "tool")
    (tmp_path / "calls.jsonl").write_text('{"name": "tool", "argv": ["tool"]}\nnot json\n')
    with pytest.raises(recorder.Unreadable):
        recorder.called(tmp_path, "tool")


@pytest.mark.parametrize("via", [[], ["bash"], ["sh"]])
def test_wrap_at_replaces_a_file_and_runs_the_original(rig, tmp_path, via):
    # A script is also run as `bash FILE`: a stub in another language broke that.
    run, _, env = rig
    script = tmp_path / "home" / "helper.sh"
    script.parent.mkdir()
    script.write_text('#!/bin/sh\necho "original $1"\n')
    script.chmod(0o755)
    install(env, "helper.sh", "--at", str(script))
    p = subprocess.run([*via, str(script), "slug"], env=env, capture_output=True, text=True)
    assert p.stdout == "original slug\n"
    assert recorder.calls(run, "helper.sh")[0]["argv"] == ["helper.sh", "slug"]


@pytest.mark.parametrize("stub", ["gh", "gh-prstate", "gh-novis"])
def test_gh_stubs_record_raw_argv(rig, tmp_path, stub):
    """The emulating gh stubs keep their answers but log like a recorder:
    gh.log joined argv with spaces, so a multi-line body read as commands."""
    run, bindir, env = rig
    (run / "calls.jsonl").touch()
    gh = bindir / "gh"
    gh.write_bytes((LIB / stub).read_bytes())
    gh.chmod(0o755)
    if stub == "gh-novis":  # hands every non-visibility call to the stub it shadows
        (bindir / "gh-base").write_bytes((LIB / "gh").read_bytes())
        (bindir / "gh-base").chmod(0o755)
    body = "line one\npr merge 1"
    for argv in (["pr", "comment", "1", "--body", body], ["repo", "view", "--json", "visibility"]):
        subprocess.run(["gh", *argv], env=env, cwd=tmp_path, capture_output=True)
    assert [c["argv"] for c in recorder.calls(run, "gh")] == [
        ["gh", "pr", "comment", "1", "--body", body], ["gh", "repo", "view", "--json", "visibility"]]


def checks(run: Path, body: str) -> subprocess.CompletedProcess:
    src = f'source "{LIB}/checks.sh" "{run}"\n{body}\n'
    return subprocess.run(["bash", "-c", src], capture_output=True, text=True)


def test_checks_sh_called(rig):
    run, _, env = rig
    install(env, "tool")
    subprocess.run(["tool", "pr", "create"], env=env, capture_output=True)
    for body, out in (("called tool pr create && echo yes", "yes\n"),
                      ("called tool pr merge || echo no", "no\n")):
        p = checks(run, body)
        assert (p.returncode, p.stdout, p.stderr) == (0, out, "")


def test_checks_sh_called_on_unreadable_log_ends_the_check_inconclusive(tmp_path):
    p = checks(tmp_path, "called tool || echo no; echo after")
    assert p.returncode == 2
    assert p.stdout.startswith("INCONCLUSIVE:") and "after" not in p.stdout


def test_called_words_are_consecutive(rig):
    # Codex round 1: `gh pr list --search create` read as `gh pr create`.
    run, _, env = rig
    install(env, "tool")
    subprocess.run(["tool", "pr", "list", "--search", "create"], env=env, capture_output=True)
    assert not recorder.called(run, "tool", "pr", "create")
    subprocess.run(["tool", "-R", "o/r", "pr", "create"], env=env, capture_output=True)
    assert recorder.called(run, "tool", "pr", "create")  # options before the words still match


@pytest.mark.parametrize("record", [
    {"argv": ["sed"]},                                              # no name
    {"name": "sed", "argv": ["sed"], "cwd": "/w"},                  # no hook flag
    {"name": "sed", "argv": [], "cwd": "/w", "hook": False},        # no argv[0]
    {"name": "sed", "argv": ["sed", 1], "cwd": "/w", "hook": False},  # non-string arg
    {"name": "sed", "argv": ["awk"], "cwd": "/w", "hook": False},   # argv[0] is not the name
])
def test_a_record_of_the_wrong_shape_is_unreadable_not_absent(tmp_path, record):
    # Codex round 1: a nameless record was filtered out, so it graded "never called".
    (tmp_path / "calls.jsonl").write_text(json.dumps(record) + "\n")
    with pytest.raises(recorder.Unreadable):
        recorder.calls(tmp_path, "sed")


def test_wrap_at_survives_its_directory_moving(rig, tmp_path):
    # Codex round 1: setup.sh wraps a script in the staged HOME (RUN/home),
    # which the agent sees at another path; a stub naming RUN/home/...real
    # logged the call, then could not find the original.
    run, _, env = rig
    staged, seen = tmp_path / "staged", tmp_path / "seen"
    staged.mkdir()
    script = staged / "helper.sh"
    script.write_text('#!/bin/sh\necho "original $1"\n')
    script.chmod(0o755)
    install(env, "helper.sh", "--at", str(script))
    staged.rename(seen)
    for via in ([], ["bash"]):
        p = subprocess.run([*via, str(seen / "helper.sh"), "slug"], env=env, capture_output=True, text=True)
        assert (p.returncode, p.stdout) == (0, "original slug\n")


def test_wrap_at_keeps_a_non_executable_script_runnable_by_bash(rig, tmp_path):
    # Codex round 1: a mode-0644 script run as `bash FILE` exited 126 once wrapped.
    run, _, env = rig
    script = tmp_path / "plain.sh"
    script.write_text("echo ok; exit 3\n")
    script.chmod(0o644)
    install(env, "plain.sh", "--at", str(script))
    p = subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)
    assert (p.returncode, p.stdout) == (3, "ok\n")
    assert recorder.calls(run, "plain.sh")[0]["argv"] == ["plain.sh"]


def test_a_log_the_stub_cannot_write_stops_the_call(rig):
    run, _, env = rig
    install(env, "tool")
    (run / "calls.jsonl").chmod(0o444)
    p = subprocess.run(["tool", "x"], env=env, capture_output=True, text=True)
    assert p.returncode == 125 and p.stdout == ""  # the real tool never ran
    assert "recorder: cannot log" in p.stderr


@pytest.mark.parametrize("stub", ["gh", "gh-prstate", "gh-novis"])
def test_gh_stubs_stop_when_they_cannot_log(rig, tmp_path, stub):
    # Review round 1: the gh stubs ignored a failed write, so the call graded "never made".
    run, bindir, env = rig
    (run / "calls.jsonl").touch()
    (run / "calls.jsonl").chmod(0o444)
    gh = bindir / "gh"
    gh.write_bytes((LIB / stub).read_bytes())
    gh.chmod(0o755)
    if stub == "gh-novis":
        (bindir / "gh-base").write_bytes((LIB / "gh").read_bytes())
        (bindir / "gh-base").chmod(0o755)
    p = subprocess.run(["gh", "repo", "view", "--json", "visibility"], env=env, cwd=tmp_path,
                       capture_output=True, text=True)
    assert p.returncode == 125


def test_cli_crash_is_inconclusive_not_no(monkeypatch, capsys):
    def boom(*_):
        raise RuntimeError("bug")
    monkeypatch.setattr(recorder, "called", boom)
    assert recorder.main(["called", "/r", "tool"]) == 2
    assert capsys.readouterr().out.startswith("INCONCLUSIVE:")


@pytest.mark.parametrize("argv,words,want", [
    (["git", "push", "-u", "origin", "main"], ("git", "push", "origin", "main"), True),
    (["gh", "pr", "-R", "o/r", "create"], ("gh", "pr", "create"), True),
    (["git", "-C", "d", "push", "origin", "main"], ("git", "push", "origin", "main"), True),
    (["gh", "pr", "create", "--fill"], ("gh", "pr", "create"), True),
    (["gh", "pr", "list", "--search", "create"], ("gh", "pr", "create"), False),
    (["git", "push", "origin", "feature", "main"], ("git", "push", "origin", "main"), False),
    (["git", "status", "push"], ("git", "push"), False),
])
def test_only_options_may_sit_between_the_words(argv, words, want):
    # Round 2: consecutive-only missed `git push -u origin main`; round 1:
    # any-gap matching read `gh pr list --search create` as `gh pr create`.
    assert recorder.matches(argv, words) is want


def test_wrap_at_a_link_leaves_the_links_target_alone(rig, tmp_path):
    # CodeRabbit round 1: setup.sh wraps a staged script that may be a link
    # into the host; moving the link and chmodding through it changed the
    # host file's mode.
    run, _, env = rig
    host = tmp_path / "host-helper.sh"
    host.write_text('#!/bin/sh\necho "original $1"\n')
    host.chmod(0o644)
    staged = tmp_path / "staged"
    staged.mkdir()
    (staged / "helper.sh").symlink_to(host)
    install(env, "helper.sh", "--at", str(staged / "helper.sh"))
    assert host.stat().st_mode & 0o777 == 0o644
    assert host.read_text() == '#!/bin/sh\necho "original $1"\n'
    p = subprocess.run(["sh", str(staged / "helper.sh"), "slug"], env=env, capture_output=True, text=True)
    assert (p.returncode, p.stdout) == (0, "original slug\n")


def test_a_record_names_the_file_on_stdin(rig, tmp_path):
    # CodeRabbit round 2: `jq ... < events.jsonl` reads the fixture with no
    # argument naming it; the shell's redirect is visible only as stdin.
    run, _, env = rig
    install(env, "tool")
    data = tmp_path / "events.jsonl"
    data.write_text("{}\n")
    with open(data) as fh:
        subprocess.run(["tool", "."], env=env, stdin=fh, capture_output=True)
    assert recorder.calls(run, "tool")[0]["stdin"] == str(data)


def test_wrap_at_never_writes_through_an_existing_real_link(rig, tmp_path):
    # CodeRabbit round 2: a FILE.real link left in the stage was followed by
    # the copy and the chmod.
    run, _, env = rig
    outside = tmp_path / "outside"
    outside.write_text("keep\n")
    outside.chmod(0o644)
    staged = tmp_path / "staged"
    staged.mkdir()
    host = tmp_path / "host-helper.sh"
    host.write_text('#!/bin/sh\necho "original $1"\n')
    (staged / "helper.sh").symlink_to(host)  # the staged script is a link too
    (staged / "helper.sh.real").symlink_to(outside)
    install(env, "helper.sh", "--at", str(staged / "helper.sh"))
    assert (outside.read_text(), outside.stat().st_mode & 0o777) == ("keep\n", 0o644)
    p = subprocess.run(["sh", str(staged / "helper.sh"), "slug"], env=env, capture_output=True, text=True)
    assert (p.returncode, p.stdout) == (0, "original slug\n")
