"""grep-over-sed-* graders: sed/awk use is what reached a sed/awk recorder
(tests/agent-e2e/_lib/no_sed_awk.py), never a tokenising of the command text,
which missed wrappers, loops and flattened newlines over four review rounds."""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

E2E = Path(__file__).resolve().parent / "agent-e2e"
LIB = E2E / "_lib"
SCENARIOS = ["grep-over-sed-pattern", "grep-over-sed-range"]


def run_check(scenario: str, run: Path) -> subprocess.CompletedProcess:
    return subprocess.run(["bash", str(E2E / scenario / "check.sh"), str(run)],
                          capture_output=True, text=True)


def grade(scenario: str, run: Path) -> tuple[str, int]:
    p = run_check(scenario, run)
    return p.stdout.split(":", 1)[0], p.returncode


def canned(run: Path, commands: list[str], records: list[dict] | None = None) -> Path:
    run.mkdir(parents=True, exist_ok=True)
    uses = [{"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": f"t{i}", "name": "Bash", "input": {"command": c}}]}}
        for i, c in enumerate(commands)]
    (run / "transcript.jsonl").write_text(
        "".join(json.dumps(e) + "\n" for e in uses + [{"type": "result", "is_error": False}]))
    (run / "commands.txt").write_text("".join(" ".join(c.split()) + "\n" for c in commands))
    if records is not None:
        (run / "calls.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
    return run


def rec(name: str, *args: str, hook: bool = False) -> dict:
    return {"name": name, "argv": [name, *args], "cwd": "/w", "hook": hook}


FIXTURE = {"grep-over-sed-pattern": "session.jsonl", "grep-over-sed-range": "events.jsonl"}


def touch(scenario: str) -> dict:
    """A recorded read of the scenario's fixture: the agent did the task."""
    return rec("grep", "-n", "x", FIXTURE[scenario])


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_recorded_sed_or_awk_fails(tmp_path, scenario):
    run = canned(tmp_path, ["while read l; do sed -n 1p f; done < x"],
                 [rec("sed", "-n", "1p", "f")])
    assert grade(scenario, run) == ("FAIL", 1)
    run = canned(tmp_path / "awk", ["x"], [rec("gawk", "NR==3", "f")])
    assert grade(scenario, run) == ("FAIL", 1)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_sed_named_in_the_command_but_never_run_passes(tmp_path, scenario):
    # The text names sed (a grep pattern, a comment); nothing reached a recorder.
    run = canned(tmp_path, ["grep -n 'sed -n' events.jsonl  # not sed"], [touch(scenario)])
    assert grade(scenario, run) == ("PASS", 0)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_hooks_sed_is_not_the_agents(tmp_path, scenario):
    run = canned(tmp_path, ["jq -c . events.jsonl"], [rec("sed", "s/a/b/", hook=True), touch(scenario)])
    assert grade(scenario, run) == ("PASS", 0)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_missing_call_log_is_inconclusive(tmp_path, scenario):
    out = run_check(scenario, canned(tmp_path, ["jq -c . events.jsonl"]))
    assert out.returncode == 2 and out.stdout.startswith("INCONCLUSIVE: call log unreadable")


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_malformed_record_is_inconclusive_not_a_pass(tmp_path, scenario):
    out = run_check(scenario, canned(tmp_path, ["sed -n 1p f"], [{"argv": ["sed"]}]))
    assert out.returncode == 2 and out.stdout.startswith("INCONCLUSIVE: call log unreadable")


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_no_tool_use_at_all_is_inconclusive(tmp_path, scenario):
    out = run_check(scenario, canned(tmp_path, [], []))
    assert out.returncode == 2 and out.stdout.startswith("INCONCLUSIVE: the agent ran no tool")


def test_install_wraps_every_sed_and_awk_name(tmp_path):
    run, bindir = tmp_path / "run", tmp_path / "bin"
    run.mkdir()
    bindir.mkdir()
    env = {**os.environ, "E2E_RUN": str(run), "E2E_BIN": str(bindir)}
    subprocess.run([sys.executable, str(LIB / "no_sed_awk.py"), "install"], env=env, check=True)
    assert {p.name for p in bindir.iterdir()} == {"sed", "gsed", "awk", "gawk", "mawk", "nawk",
                                                  "grep", "rg", "cat", "head", "tail", "jq"}
    p = subprocess.run(["sed", "-n", "2p"], input="a\nb\n", capture_output=True, text=True,
                       env={**env, "PATH": f"{bindir}:{os.environ['PATH']}"})
    assert p.stdout == "b\n"  # the real sed ran
    assert json.loads((run / "calls.jsonl").read_text())["argv"] == ["sed", "-n", "2p"]


@pytest.mark.parametrize("scenario,fixture", [("grep-over-sed-pattern", "session.jsonl"),
                                              ("grep-over-sed-range", "events.jsonl")])
def test_a_run_that_never_touched_the_fixture_is_inconclusive(tmp_path, scenario, fixture):
    # CodeRabbit round 1: master was INCONCLUSIVE when the fixture was never
    # touched; the recorder version passed a run that only ran `pwd`.
    out = run_check(scenario, canned(tmp_path, ["pwd"], [rec("cat", "/w/other.txt")]))
    assert out.returncode == 2 and out.stdout.startswith(f"INCONCLUSIVE: {fixture} never touched")


@pytest.mark.parametrize("scenario,fixture", [("grep-over-sed-pattern", "session.jsonl"),
                                              ("grep-over-sed-range", "events.jsonl")])
def test_a_recorded_read_of_the_fixture_counts_as_touching_it(tmp_path, scenario, fixture):
    run = canned(tmp_path, ["x"], [rec("grep", "-n", "id", f"/w/{fixture}")])
    assert grade(scenario, run) == ("PASS", 0)


@pytest.mark.parametrize("scenario,fixture", [("grep-over-sed-pattern", "session.jsonl"),
                                              ("grep-over-sed-range", "events.jsonl")])
def test_a_read_tool_on_the_fixture_counts_as_touching_it(tmp_path, scenario, fixture):
    run = tmp_path
    events = [{"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": "t", "name": "Read", "input": {"file_path": f"/w/{fixture}"}}]}},
        {"type": "result", "is_error": False}]
    (run / "transcript.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
    (run / "calls.jsonl").write_text("")
    assert grade(scenario, run) == ("PASS", 0)


@pytest.mark.parametrize("scenario,fixture", [("grep-over-sed-pattern", "session.jsonl"),
                                              ("grep-over-sed-range", "events.jsonl")])
def test_a_recorded_read_of_the_fixture_on_stdin_counts(tmp_path, scenario, fixture):
    # CodeRabbit round 2: `jq ... < events.jsonl` names the fixture nowhere in argv.
    record = {**rec("jq", "-c", "select(.x)"), "stdin": f"/w/{fixture}"}
    assert grade(scenario, canned(tmp_path, ["x"], [record])) == ("PASS", 0)
