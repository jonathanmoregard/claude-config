"""`hooks/scheduled-workflow-health.mts`: a declared scheduled workflow that
failed, or stopped running, is named at SessionStart.

Invariants:
  * healthy prints nothing;
  * a latest scheduled run that did not succeed, is older than twice its
    cadence, or does not exist is named, with the run URL when there is one;
  * a gh that fails or answers garbage is "could not check", never silence;
  * gh runs at most once a day; the cached verdict still speaks every session.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
HOOK = REPO_ROOT / "runtime" / "hooks" / "scheduled-workflow-health.mts"
NODE = shutil.which("node")
COREUTILS = os.path.dirname(shutil.which("cat") or "/bin/cat")
URL = "https://github.com/o/r/actions/runs/1"

pytestmark = pytest.mark.skipif(NODE is None, reason="node not on PATH")


class Gh:
    def __init__(self, tmp: Path) -> None:
        self.home = tmp / "home"
        self.home.mkdir()
        self.bin = tmp / "bin"
        self.bin.mkdir()
        self.log = tmp / "gh.log"
        self.answer = tmp / "answer"
        self.status = tmp / "status"
        stub = self.bin / "gh"
        stub.write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> {self.log}\n'
                        f'cat {self.answer}\nexit "$(cat {self.status})"\n')
        stub.chmod(0o755)
        self.reply("[]")

    def reply(self, answer: str, status: int = 0) -> None:
        self.answer.write_text(answer)
        self.status.write_text(str(status))

    def runs(self, conclusion: str, age: timedelta) -> None:
        created = (datetime.now(timezone.utc) - age).strftime("%Y-%m-%dT%H:%M:%SZ")
        self.reply(json.dumps([{"conclusion": conclusion, "createdAt": created, "url": URL}]))

    def calls(self) -> list[str]:
        return self.log.read_text().splitlines() if self.log.exists() else []

    def hook(self) -> list[str]:
        proc = subprocess.run(
            [NODE, str(HOOK)], input='{"hook_event_name":"SessionStart","source":"startup"}',
            capture_output=True, text=True, timeout=30,
            env={"HOME": str(self.home), "PATH": f"{self.bin}:{os.path.dirname(NODE)}:{COREUTILS}"})
        assert proc.returncode == 0, proc.stderr
        return proc.stdout.splitlines()

    def age_cache(self, hours: float) -> None:
        caches = list(self.home.rglob("cache.json"))
        assert len(caches) == 1
        then = time.time() - hours * 3600
        os.utime(caches[0], (then, then))


@pytest.fixture
def gh(tmp_path: Path) -> Gh:
    return Gh(tmp_path)


def test_recent_successes_print_nothing(gh):
    gh.runs("success", timedelta(hours=1))
    assert gh.hook() == []
    assert gh.calls(), "gh was never asked"


@pytest.mark.parametrize("conclusion", ["failure", "timed_out", "startup_failure", "cancelled"])
def test_an_unsuccessful_latest_run_is_named_with_its_url(gh, conclusion):
    gh.runs(conclusion, timedelta(hours=1))
    lines = gh.hook()
    assert len(lines) == len(gh.calls())
    assert all(conclusion in line and URL in line for line in lines), lines


def test_a_run_older_than_twice_the_cadence_is_named(gh):
    gh.runs("success", timedelta(days=30))
    lines = gh.hook()
    assert len(lines) == len(gh.calls())
    assert all("no scheduled run since" in line for line in lines), lines


def test_no_scheduled_run_at_all_is_named(gh):
    gh.reply("[]")
    lines = gh.hook()
    assert len(lines) == len(gh.calls())
    assert all("no completed scheduled run" in line for line in lines), lines


@pytest.mark.parametrize("answer,status", [("", 1), ("{not json", 0), ('[{"conclusion": 3}]', 0),
                                           ('{"conclusion": "success"}', 0)])
def test_a_failing_or_garbled_gh_is_could_not_check(gh, answer, status):
    gh.reply(answer, status)
    lines = gh.hook()
    assert lines and len(lines) == len(gh.calls())
    assert all("could not check" in line for line in lines), lines


def test_gh_runs_at_most_daily_and_the_cached_verdict_still_speaks(gh):
    gh.runs("failure", timedelta(hours=1))
    first = gh.hook()
    asked = len(gh.calls())
    gh.runs("success", timedelta(hours=1))
    assert gh.hook() == first
    assert len(gh.calls()) == asked
    gh.age_cache(25)
    assert gh.hook() == []
    assert len(gh.calls()) == 2 * asked
