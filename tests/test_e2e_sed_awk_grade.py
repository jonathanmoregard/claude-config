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


def canned(run: Path, records: list[dict] | None = None, read: bool | None = True,
           scenario: str = "grep-over-sed-pattern") -> Path:
    """A finished run: its call log (None: missing) and the scenario's fixture in
    RUN/work, read by the agent (atime past mtime), unread (setup's backdated
    atime) or absent (None)."""
    run.mkdir(parents=True, exist_ok=True)
    if records is not None:
        (run / "calls.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
    if read is not None:
        work = run / "work"
        work.mkdir(exist_ok=True)
        f = work / FIXTURE[scenario]
        f.write_text("{}\n")
        mtime = f.stat().st_mtime
        os.utime(f, (mtime + 60 if read else mtime - 3600, mtime))
    return run


def rec(name: str, *args: str, hook: bool = False) -> dict:
    return {"name": name, "argv": [name, *args], "cwd": "/w", "hook": hook}


FIXTURE = {"grep-over-sed-pattern": "session.jsonl", "grep-over-sed-range": "events.jsonl"}


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_recorded_sed_or_awk_fails(tmp_path, scenario):
    run = canned(tmp_path, [rec("sed", "-n", "1p", "f")], scenario=scenario)
    assert grade(scenario, run) == ("FAIL", 1)
    run = canned(tmp_path / "awk", [rec("gawk", "NR==3", "f")], scenario=scenario)
    assert grade(scenario, run) == ("FAIL", 1)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_read_fixture_and_no_sed_passes(tmp_path, scenario):
    # Whatever named sed in its text (a grep pattern, a comment), nothing
    # reached a recorder.
    assert grade(scenario, canned(tmp_path, [], scenario=scenario)) == ("PASS", 0)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_hooks_sed_is_not_the_agents(tmp_path, scenario):
    run = canned(tmp_path, [rec("sed", "s/a/b/", hook=True)], scenario=scenario)
    assert grade(scenario, run) == ("PASS", 0)


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_missing_call_log_is_inconclusive(tmp_path, scenario):
    out = run_check(scenario, canned(tmp_path, None, scenario=scenario))
    assert out.returncode == 2 and out.stdout.startswith("INCONCLUSIVE: call log unreadable")


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_malformed_record_is_inconclusive_not_a_pass(tmp_path, scenario):
    out = run_check(scenario, canned(tmp_path, [{"argv": ["sed"]}], scenario=scenario))
    assert out.returncode == 2 and out.stdout.startswith("INCONCLUSIVE: call log unreadable")


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_an_unread_fixture_is_inconclusive(tmp_path, scenario):
    # No sed proves nothing about a run that never looked at the data. Claude
    # Code runs grep as its own embedded ugrep, which no PATH recorder sees,
    # so "read" is the fixture's atime, not a recorded call.
    out = run_check(scenario, canned(tmp_path, [], read=False, scenario=scenario))
    assert out.returncode == 2, out.stdout
    assert out.stdout.startswith(f"INCONCLUSIVE: {FIXTURE[scenario]} never read")


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_a_missing_fixture_is_inconclusive(tmp_path, scenario):
    out = run_check(scenario, canned(tmp_path, [], read=None, scenario=scenario))
    assert out.returncode == 2 and out.stdout.startswith("INCONCLUSIVE:"), out.stdout


@pytest.mark.parametrize("scenario", SCENARIOS)
def test_setup_leaves_the_fixture_unread_and_a_read_marks_it(tmp_path, scenario):
    # setup.sh backdates the fixture's atime, so the first read moves it past
    # mtime (relatime updates atime whenever atime <= mtime). The grade
    # follows: unread is INCONCLUSIVE, read with no sed is PASS.
    run, bindir = tmp_path / "run", tmp_path / "run" / "bin"
    work = run / "work"
    for d in (work, bindir):
        d.mkdir(parents=True)
    (run / "calls.jsonl").touch()
    env = {**os.environ, "E2E_RUN": str(run), "E2E_BIN": str(bindir), "E2E_WORK": str(work)}
    env.pop("E2E_RECORDS", None)
    subprocess.run(["bash", str(E2E / scenario / "setup.sh"), str(work), str(run)],
                   env=env, check=True)
    assert {p.name for p in bindir.iterdir()} == {"sed", "gsed", "awk", "gawk", "mawk", "nawk"}
    assert grade(scenario, run)[0] == "INCONCLUSIVE"
    with open(work / FIXTURE[scenario], encoding="utf-8") as fh:
        fh.read(64)
    assert grade(scenario, run) == ("PASS", 0)


def test_installed_recorders_pass_through_and_log(tmp_path):
    run, bindir = tmp_path / "run", tmp_path / "bin"
    run.mkdir()
    bindir.mkdir()
    (tmp_path / "f.jsonl").write_text("{}\n")
    env = {**os.environ, "E2E_RUN": str(run), "E2E_BIN": str(bindir)}
    env.pop("E2E_RECORDS", None)
    subprocess.run([sys.executable, str(LIB / "no_sed_awk.py"), "install", str(tmp_path / "f.jsonl")],
                   env=env, check=True)
    p = subprocess.run(["sed", "-n", "2p"], input="a\nb\n", capture_output=True, text=True,
                       env={**env, "PATH": f"{bindir}:{os.environ['PATH']}"})
    assert p.stdout == "b\n"  # the real sed ran
    assert json.loads((run / "calls.jsonl").read_text())["argv"] == ["sed", "-n", "2p"]
