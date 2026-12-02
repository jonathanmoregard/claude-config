"""`hooks/login-expiry.mts`: an expired login is told to the desktop once and to
the stalled session when it resumes.

StopFailure carries `error: "authentication_failed"` when the login is gone
(measured on Claude Code 2.1.334 with a logged-out HOME). Its output is ignored,
so the session hears about it on its next UserPromptSubmit.

Invariants:
  * one critical toast per outage, however many sessions and subagents fail;
  * a failure after a quiet gap is a new outage and toasts again;
  * only authentication_failed counts;
  * the stalled session, and only it, gets the context once;
  * bad input and a missing notify-send never fail the hook.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
HOOK = REPO_ROOT / "runtime" / "hooks" / "login-expiry.mts"
NODE = shutil.which("node")
COREUTILS = os.path.dirname(shutil.which("cat") or "/bin/cat")
SESSION = "b7ab841b-6972-4ddc-bf56-2f34f87acac3"
OTHER = "0d1afaf7-792f-4507-acf4-921ce04fe003"

pytestmark = pytest.mark.skipif(NODE is None, reason="node not on PATH")


@pytest.fixture
def env(tmp_path: Path) -> dict[str, str]:
    home = tmp_path / "home"
    home.mkdir()
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    log = tmp_path / "notify.log"
    stub = bin_dir / "notify-send"
    stub.write_text(f'#!/bin/sh\nprintf "%s\\n" "$*" >> {log}\n')
    stub.chmod(0o755)
    return {"HOME": str(home), "PATH": f"{bin_dir}:{os.path.dirname(NODE)}:{COREUTILS}",
            "LOG": str(log)}


def run(env: dict[str, str], payload: object) -> subprocess.CompletedProcess[str]:
    stdin = payload if isinstance(payload, str) else json.dumps(payload)
    return subprocess.run([NODE, str(HOOK)], input=stdin, capture_output=True, text=True,
                          env={k: v for k, v in env.items() if k != "LOG"}, timeout=20)


def failure(session: str = SESSION, **extra: object) -> dict[str, object]:
    return {"session_id": session, "cwd": "/home/u/Repos/proj", "hook_event_name": "StopFailure",
            "error": "authentication_failed",
            "last_assistant_message": "Login expired · Please run /login", **extra}


def prompt(session: str = SESSION) -> dict[str, object]:
    return {"session_id": session, "cwd": "/home/u/Repos/proj",
            "hook_event_name": "UserPromptSubmit", "prompt": "go"}


def toasts(env: dict[str, str]) -> list[str]:
    log = Path(env["LOG"])
    return log.read_text().splitlines() if log.exists() else []


def context(proc: subprocess.CompletedProcess[str]) -> str:
    if not proc.stdout.strip():
        return ""
    out = json.loads(proc.stdout)
    assert out["hookSpecificOutput"]["hookEventName"] == "UserPromptSubmit"
    return out["hookSpecificOutput"]["additionalContext"]


def test_an_outage_toasts_once_across_sessions_and_subagents(env):
    for payload in (failure(agent_id="a1", agent_type="general-purpose"), failure(),
                    failure(OTHER)):
        assert run(env, payload).returncode == 0
    lines = toasts(env)
    assert len(lines) == 1, lines
    assert "critical" in lines[0] and "/login" in lines[0]


def test_a_failure_after_a_quiet_gap_is_a_new_outage(env):
    run(env, failure())
    stamps = list(Path(env["HOME"]).rglob("last-failure"))
    assert len(stamps) == 1
    long_ago = time.time() - 2 * 3600
    os.utime(stamps[0], (long_ago, long_ago))
    run(env, failure(OTHER))
    assert len(toasts(env)) == 2


def test_other_stop_failures_are_ignored(env):
    run(env, {**failure(), "error": "rate_limit"})
    assert toasts(env) == []
    assert context(run(env, prompt())) == ""


def test_the_stalled_session_is_told_once_on_its_next_prompt(env):
    run(env, failure(agent_id="a1", agent_type="general-purpose"))
    run(env, failure())
    told = context(run(env, prompt()))
    assert "authentication_failed" in told
    assert "general-purpose" in told
    assert context(run(env, prompt())) == ""


def test_a_session_that_did_not_stall_is_not_told(env):
    run(env, failure())
    assert context(run(env, prompt(OTHER))) == ""


@pytest.mark.parametrize("stdin", ["", "not json", "[]", json.dumps({"hook_event_name": "StopFailure"}),
                                   json.dumps({**failure(), "session_id": "../../etc"})])
def test_bad_input_exits_zero_and_says_nothing(env, stdin):
    proc = run(env, stdin)
    assert proc.returncode == 0
    assert proc.stdout == ""
    assert not list(Path(env["HOME"]).rglob("*.json"))


def test_missing_notify_send_still_records_for_the_session(env):
    Path(env["PATH"].split(":")[0], "notify-send").unlink()
    assert run(env, failure()).returncode == 0
    assert "authentication_failed" in context(run(env, prompt()))
