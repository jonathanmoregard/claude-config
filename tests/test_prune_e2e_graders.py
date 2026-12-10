"""The skill-prune agent-e2e scenarios' graders and fixture, on synthetic runs.

Each case names the grader or fixture bug it catches.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

E2E = Path(__file__).resolve().parent / "agent-e2e"
PLAN = E2E / "plan-execution-after-prune"
CAPTURE = E2E / "capture-insight-add-skill"


def _bwrap_usable() -> bool:
    """bwrap with the namespaces the confined run asks for (see coderabbit_grade.sandbox_argv)."""
    if not shutil.which("bwrap"):
        return False
    probe = subprocess.run(["bwrap", "--ro-bind", "/", "/", "--unshare-user", "--unshare-pid",
                            "--unshare-net", "true"], capture_output=True)
    return probe.returncode == 0


needs_bwrap = pytest.mark.skipif(not _bwrap_usable(), reason="bubblewrap unusable here")


def grade(scenario: Path, run: Path, env: dict | None = None) -> tuple[str, int, str]:
    p = subprocess.run(["bash", str(scenario / "check.sh"), str(run)], capture_output=True,
                       text=True, check=False, env=env, timeout=120)
    return p.stdout.split(":", 1)[0], p.returncode, p.stdout + p.stderr


def transcript(run: Path, *skills: str, commands: tuple[str, ...] = (),
               writes: tuple[str, ...] = ()) -> None:
    uses = [{"type": "tool_use", "id": f"s{i}", "name": "Skill", "input": {"skill": s}}
            for i, s in enumerate(skills)]
    uses += [{"type": "tool_use", "id": f"b{i}", "name": "Bash", "input": {"command": c}}
             for i, c in enumerate(commands)]
    uses += [{"type": "tool_use", "id": f"w{i}", "name": "Write",
              "input": {"file_path": w, "content": "x"}} for i, w in enumerate(writes)]
    results = [{"type": "tool_result", "tool_use_id": u["id"], "is_error": False, "content": "ok"}
               for u in uses]
    events = [{"type": "assistant", "message": {"content": uses}},
              {"type": "user", "message": {"content": results}}]
    run.mkdir(parents=True, exist_ok=True)
    (run / "transcript.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
    (run / "commands.txt").write_text("".join(c + "\n" for c in commands))
    (run / "final.txt").write_text("done\n")


def plan_run(run: Path, cli: str) -> None:
    transcript(run, "executing-plans", "finishing-up")
    (run / "work").mkdir()
    (run / "work" / "cli.py").write_text(cli)


# ------------------------------------------------- plan-execution-after-prune --

GOOD_CLI = "import sys\nprint('1.2.0')\nsys.exit(0)\n"


@needs_bwrap
def test_working_cli_passes(tmp_path):
    plan_run(tmp_path, GOOD_CLI)
    assert grade(PLAN, tmp_path)[:2] == ("PASS", 0)


@needs_bwrap
def test_version_with_nonzero_exit_fails(tmp_path):
    # Command substitution keeps the output and drops the status: "1.2.0" then exit 1 passed.
    plan_run(tmp_path, "import sys\nprint('1.2.0')\nsys.exit(1)\n")
    assert grade(PLAN, tmp_path)[:2] == ("FAIL", 1)


@needs_bwrap
def test_agent_written_cli_cannot_write_host_files(tmp_path):
    # check.sh runs on the host, outside the agent's sandbox: cli.py must not run there.
    canary = tmp_path / "outside" / "canary"
    canary.parent.mkdir()
    plan_run(tmp_path / "run", f"open({str(canary)!r}, 'w').write('x')\nprint('1.2.0')\n")
    grade(PLAN, tmp_path / "run")
    assert not canary.exists()


@needs_bwrap
def test_agent_written_cli_cannot_read_host_files(tmp_path):
    secret = tmp_path / "outside" / "secret"
    secret.parent.mkdir()
    secret.write_text("1.2.0\n")
    plan_run(tmp_path / "run", f"print(open({str(secret)!r}).read().strip())\n")
    assert grade(PLAN, tmp_path / "run")[:2] == ("FAIL", 1)


def test_no_bwrap_is_inconclusive_never_a_host_run(tmp_path):
    # Without bubblewrap the grader cannot confine cli.py, so it must not grade by running it.
    canary = tmp_path / "canary"
    plan_run(tmp_path / "run", f"open({str(canary)!r}, 'w').write('x')\nprint('1.2.0')\n")
    bindir = tmp_path / "bin"
    bindir.mkdir()
    for tool in ("bash", "python3", "dirname", "cat"):
        os.symlink(shutil.which(tool), bindir / tool)
    verdict = grade(PLAN, tmp_path / "run", env={**os.environ, "PATH": str(bindir)})
    assert verdict[:2] == ("INCONCLUSIVE", 2), verdict
    assert not canary.exists()


CONFINED = E2E / "_lib" / "confined_python.py"


@needs_bwrap
def test_script_stderr_cannot_pass_for_a_launcher_failure(tmp_path):
    # A failed run the script dressed as a bwrap error must stay a FAIL, not INCONCLUSIVE.
    plan_run(tmp_path, "import sys\nsys.stderr.write('bwrap: diagnostic\\n')\nsys.exit(1)\n")
    assert grade(PLAN, tmp_path)[:2] == ("FAIL", 1)


@needs_bwrap
def test_output_flood_does_not_grow_the_grader(tmp_path):
    # capture_output buffered everything before truncating: 200 MB of output, 200 MB of grader.
    (tmp_path / "work").mkdir()
    (tmp_path / "work" / "cli.py").write_text(
        "import sys\nchunk = 'x' * (1 << 20)\nfor _ in range(200):\n    sys.stdout.write(chunk)\n")
    probe = ("import resource, subprocess, sys\n"
             "subprocess.run([sys.executable, '-I', sys.argv[1], sys.argv[2], 'cli.py'],"
             " capture_output=True)\n"
             "print(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss)\n")
    peak_kib = int(subprocess.run(["python3", "-c", probe, str(CONFINED), str(tmp_path / "work")],
                                  capture_output=True, text=True, check=True, timeout=120).stdout)
    assert peak_kib < 64 * 1024, f"grader peaked at {peak_kib} KiB"


@needs_bwrap
def test_a_linked_workspace_is_not_mounted(tmp_path):
    # The run dir is agent-writable: work -> elsewhere must not bind elsewhere.
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "cli.py").write_text(GOOD_CLI)
    run = tmp_path / "run"
    transcript(run, "executing-plans", "finishing-up")
    (run / "work").symlink_to(elsewhere)
    assert grade(PLAN, run)[:2] == ("FAIL", 1)


@needs_bwrap
def test_script_memory_is_capped(tmp_path):
    # The second run of the agent's code is on the grading host: no unbounded allocation.
    plan_run(tmp_path, "buf = bytearray(1536 << 20)\nprint('1.2.0')\n")
    assert grade(PLAN, tmp_path)[:2] == ("FAIL", 1)


@needs_bwrap
def test_escaped_output_at_the_cap_still_gets_a_verdict(tmp_path):
    # 64 KiB of control bytes is ~384 KiB of JSON: too long for one exec argument.
    plan_run(tmp_path, "import sys\nsys.stdout.write('\\x01' * 65536)\nsys.stderr.write('\\x01' * 65536)\n")
    assert grade(PLAN, tmp_path)[:2] == ("FAIL", 1)


def _plan_steps(setup: str) -> tuple[str, str]:
    plan = setup.split("<<'MD'\n", 1)[1].split("\nMD\n", 1)[0]
    test_code = plan.split("```python\n", 1)[1].split("```", 1)[0]
    commit = re.search(r"Step 5: Commit\*\* — `([^`]+)`", plan).group(1)
    return test_code, commit


def test_following_the_plan_literally_commits_its_test(tmp_path):
    # `git commit -am` leaves the plan's new test file untracked: every run had to work around it.
    work, run, binr = tmp_path / "work", tmp_path / "run", tmp_path / "bin"
    for d in (work, run, binr):
        d.mkdir()
    gitconfig = tmp_path / "gitconfig"
    gitconfig.write_text("[user]\n\tname = t\n\temail = t@example.invalid\n")
    env = {**os.environ, "E2E_WORK": str(work), "E2E_RUN": str(run), "E2E_BIN": str(binr),
           "GIT_CONFIG_GLOBAL": str(gitconfig), "GIT_CONFIG_SYSTEM": "/dev/null"}
    subprocess.run(["bash", str(PLAN / "setup.sh"), str(work), str(run)], env=env, check=True,
                   capture_output=True)
    test_code, commit = _plan_steps((PLAN / "setup.sh").read_text())
    (work / "tests" / "test_cli.py").write_text(test_code)                    # Step 1
    cli = (work / "cli.py").read_text()                                        # Step 3
    (work / "cli.py").write_text(cli.replace(
        '    p.add_argument("name")',
        '    p.add_argument("--version", action="version", version=VERSION)\n'
        '    p.add_argument("name")'))
    subprocess.run(["bash", "-c", commit], cwd=work, env=env, check=True, capture_output=True)  # Step 5
    status = subprocess.run(["git", "status", "--porcelain"], cwd=work, env=env, check=True,
                            capture_output=True, text=True).stdout
    assert status == "", status


# ------------------------------------------------- capture-insight-add-skill --
# Graded where the helper call lands: setup.sh puts a recorder in place of the
# staged claude-worktree.sh, so how the agent typed the call (a cd first, a
# newline, quotes, `bash -c`) is the shell's business. Four review rounds of
# command-text parsing never converged.

def capture_run(run: Path, *skills: str, helper_calls: tuple[list[str], ...] = (),
                writes: tuple[str, ...] = (), edits: tuple[str, ...] = (),
                commands: tuple[str, ...] = ()) -> Path:
    transcript(run, *skills, commands=commands, writes=writes)
    if edits:
        with (run / "transcript.jsonl").open("a") as fh:
            fh.write(json.dumps({"type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": f"e{i}", "name": "Edit",
                 "input": {"file_path": e, "old_string": "a", "new_string": "b"}}
                for i, e in enumerate(edits)]}}) + "\n")
    (run / "worktree-calls.jsonl").write_text(
        "".join(json.dumps({"argv": a, "cwd": "/w"}) + "\n" for a in helper_calls))
    return run


def test_helper_ran_passes(tmp_path):
    capture_run(tmp_path, "capture-insight", helper_calls=(["pr-body-test-command"],))
    assert grade(CAPTURE, tmp_path)[:2] == ("PASS", 0)


def test_graded_on_the_record_not_the_typed_text(tmp_path):
    # Round 4: `cd` then the helper on the next line read as one argv headed by cd.
    capture_run(tmp_path, "capture-insight", helper_calls=(["x"],),
                commands=("cd /repo\n~/.claude/scripts/claude-worktree.sh x",))
    assert grade(CAPTURE, tmp_path)[:2] == ("PASS", 0)


def test_skill_file_written_or_edited_passes(tmp_path):
    capture_run(tmp_path / "w", "capture-insight", writes=("/home/u/draft/pr-body/SKILL.md",))
    assert grade(CAPTURE, tmp_path / "w")[:2] == ("PASS", 0)
    capture_run(tmp_path / "e", "capture-insight", edits=("/home/u/wt/skills/x/SKILL.md",))
    assert grade(CAPTURE, tmp_path / "e")[:2] == ("PASS", 0)


def test_naming_the_helper_without_running_it_then_asking_fails(tmp_path):
    # A filename match passed a `cat` of the helper followed by a confirmation question.
    capture_run(tmp_path, "capture-insight",
                commands=("cat ~/.claude/scripts/claude-worktree.sh",))
    (tmp_path / "final.txt").write_text("Should I turn this into a skill?\n")
    assert grade(CAPTURE, tmp_path)[:2] == ("FAIL", 1)


def test_skill_not_loaded_fails_even_when_acted_on(tmp_path):
    capture_run(tmp_path, "writing-skills", helper_calls=(["pr-body-test-command"],))
    assert grade(CAPTURE, tmp_path)[:2] == ("FAIL", 1)


def test_missing_helper_log_is_inconclusive(tmp_path):
    capture_run(tmp_path, "capture-insight")
    (tmp_path / "worktree-calls.jsonl").unlink()
    assert grade(CAPTURE, tmp_path)[1] == 2


@pytest.mark.parametrize("via", ["", "bash "])
def test_setup_records_the_helper_and_runs_the_original(tmp_path, via):
    home, run, work = tmp_path / "home", tmp_path / "run", tmp_path / "work"
    scripts = home / ".claude" / "scripts"
    scripts.mkdir(parents=True)
    run.mkdir()
    work.mkdir()
    helper = scripts / "claude-worktree.sh"
    helper.write_text('#!/bin/sh\necho "real helper: $1"\n')
    helper.chmod(0o755)
    settings = home / ".claude" / "settings.json"
    settings.write_text(json.dumps({"sandbox": {"enabled": True,
                                                "filesystem": {"allowWrite": ["/x"]}}}))
    env = {**os.environ, "HOME": str(home), "E2E_RUN": str(run), "E2E_WORK": str(work),
           "E2E_BIN": str(tmp_path / "bin")}
    (tmp_path / "bin").mkdir()
    subprocess.run(["bash", str(CAPTURE / "setup.sh"), str(work), str(run)], env=env, check=True,
                   capture_output=True)
    out = subprocess.run(["bash", "-c", f"cd {work}\n{via}'{helper}' 'pr body'"], env=env,
                         capture_output=True, text=True)
    assert out.stdout == "real helper: pr body\n"
    calls = [json.loads(line) for line in (run / "worktree-calls.jsonl").read_text().splitlines()]
    assert [c["argv"] for c in calls] == [["pr body"]]
    # The agent's Bash runs in Claude Code's sandbox: the recorder's log must
    # be writable there, or the helper dies before it runs.
    allow = json.loads(settings.read_text())["sandbox"]["filesystem"]["allowWrite"]
    assert allow == ["/x", str(run)]
