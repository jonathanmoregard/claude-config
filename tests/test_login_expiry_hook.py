"""`hooks/login-expiry.mts`: an expired login is told to the desktop once and to
the stalled session when it resumes.

StopFailure carries `error: "authentication_failed"` when the login is gone
(measured on Claude Code 2.1.334 with a logged-out HOME). Its output is ignored,
so the session hears about it on its next UserPromptSubmit.

Invariants:
  * one critical toast per outage, however many sessions and subagents fail,
    together or apart;
  * a toast that did not reach the desktop is owed to the next failure;
  * a failure after a quiet gap is a new outage and toasts again;
  * only authentication_failed counts;
  * the stalled session, and only it, gets the context once, every failure in
    it included, however they interleave with its prompts;
  * bad input and a missing notify-send never fail the hook.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
HOOK = REPO_ROOT / "runtime" / "hooks" / "login-expiry.mts"
NODE = shutil.which("node")
BASH = shutil.which("bash")
COREUTILS = os.path.dirname(shutil.which("cat") or "/bin/cat")
SESSION = "b7ab841b-6972-4ddc-bf56-2f34f87acac3"
OTHER = "0d1afaf7-792f-4507-acf4-921ce04fe003"

pytestmark = pytest.mark.skipif(NODE is None, reason="node not on PATH")


@pytest.fixture
def env(tmp_path: Path) -> dict[str, str]:
    return make_env(tmp_path)


def make_env(tmp_path: Path) -> dict[str, str]:
    home = tmp_path / "home"
    home.mkdir(parents=True)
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
    assert not [p for p in Path(env["HOME"]).rglob("*") if p.is_file()]


def test_missing_notify_send_still_records_for_the_session(env):
    Path(env["PATH"].split(":")[0], "notify-send").unlink()
    assert run(env, failure()).returncode == 0
    assert "authentication_failed" in context(run(env, prompt()))


def test_a_toast_that_did_not_reach_the_desktop_is_retried(env):
    stub = Path(env["PATH"].split(":")[0], "notify-send")
    saved = stub.read_text()
    stub.unlink()
    run(env, failure())
    stub.write_text(saved)
    stub.chmod(0o755)
    run(env, failure(OTHER))
    assert len(toasts(env)) == 1


def run_together(envs_payloads: list[tuple[dict[str, str], object]]) -> None:
    """Start every hook first; each blocks reading stdin until all are released."""
    procs = [subprocess.Popen([NODE, str(HOOK)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True,
                              env={k: v for k, v in e.items() if k != "LOG"})
             for e, _ in envs_payloads]
    time.sleep(0.5)
    for proc, (_, payload) in zip(procs, envs_payloads):
        proc.stdin.write(json.dumps(payload))
    for proc in procs:
        proc.stdin.close()
    for proc in procs:
        out, _ = proc.communicate(timeout=20)
        assert proc.returncode == 0 and out == ""


def test_parallel_failures_of_one_session_are_all_told(env):
    agents = [f"worker-{i}" for i in range(8)]
    run_together([(env, failure(agent_type=a)) for a in agents])
    told = context(run(env, prompt()))
    assert [a for a in agents if a not in told] == []


def test_failures_landing_while_the_session_is_told_are_told_exactly_once(env):
    agents = [f"worker-{i:02d}" for i in range(40)]
    with ThreadPoolExecutor(40) as pool:
        told = list(pool.map(lambda p: context(run(env, p)),
                             [p for a in agents for p in (failure(agent_type=a), prompt())]))
    told.append(context(run(env, prompt())))
    assert [sum(t.count(a) for t in told) for a in agents] == [1] * len(agents)


def test_failures_starting_an_outage_together_toast_once(tmp_path):
    for attempt in range(5):
        fresh = make_env(tmp_path / str(attempt))
        run_together([(fresh, failure(f"{i:08d}-0000-4000-8000-000000000000"))
                      for i in range(16)])
        assert len(toasts(fresh)) == 1, f"attempt {attempt}"


def test_a_lock_left_by_a_killed_holder_is_broken_by_one_waiter(tmp_path):
    for attempt in range(10):
        fresh = make_env(tmp_path / str(attempt))
        lock = Path(fresh["HOME"], ".local/state/claude-login-expiry/toast.lock")
        lock.mkdir(parents=True)
        long_ago = time.time() - 60
        os.utime(lock, (long_ago, long_ago))
        run_together([(fresh, failure(f"{i:08d}-0000-4000-8000-000000000000"))
                      for i in range(16)])
        assert len(toasts(fresh)) == 1, f"attempt {attempt}"


@pytest.mark.skipif(shutil.which("setsid") is None, reason="setsid not on PATH")
def test_the_stopfailure_launcher_returns_before_the_recorder_finishes(tmp_path):
    env = make_env(tmp_path)
    hooks = Path(env["HOME"], ".claude", "hooks")
    hooks.mkdir(parents=True)
    shutil.copy(HOOK, hooks / HOOK.name)
    Path(env["PATH"].split(":")[0], "notify-send").write_text(
        f'#!/bin/sh\nsleep 3\nprintf "%s\\n" "$*" >> {env["LOG"]}\n')
    settings = json.loads((REPO_ROOT / "runtime" / "settings.json").read_text())
    command = next(h["command"] for group in settings["hooks"]["StopFailure"]
                   if group.get("matcher") == "authentication_failed" for h in group["hooks"])
    launcher_env = {k: v for k, v in env.items() if k != "LOG"}
    launcher_env["PATH"] += ":" + os.path.dirname(shutil.which("setsid"))
    started = time.monotonic()
    subprocess.run([BASH, "-c", command], input=json.dumps(failure()), capture_output=True,
                   text=True, env=launcher_env, timeout=20)
    assert time.monotonic() - started < 2
    deadline = time.monotonic() + 10
    while not toasts(env) and time.monotonic() < deadline:
        time.sleep(0.1)
    assert len(toasts(env)) == 1


@pytest.mark.skipif(shutil.which("setsid") is None, reason="setsid not on PATH")
def test_the_hook_commands_run_when_home_holds_a_space(tmp_path):
    env = make_env(tmp_path)
    env["HOME"] = str(tmp_path / "my home")
    hooks = Path(env["HOME"], ".claude", "hooks")
    hooks.mkdir(parents=True)
    shutil.copy(HOOK, hooks / HOOK.name)
    settings = json.loads((REPO_ROOT / "runtime" / "settings.json").read_text())
    launcher_env = {k: v for k, v in env.items() if k != "LOG"}
    launcher_env["PATH"] += ":" + os.path.dirname(shutil.which("setsid"))

    def run_registered(event: str, payload: object) -> subprocess.CompletedProcess[str]:
        command = next(h["command"] for group in settings["hooks"][event] for h in group["hooks"]
                       if HOOK.name in h["command"])
        return subprocess.run([BASH, "-c", command], input=json.dumps(payload),
                              capture_output=True, text=True, env=launcher_env, timeout=20)

    run_registered("StopFailure", failure())
    deadline = time.monotonic() + 10
    while not toasts(env) and time.monotonic() < deadline:
        time.sleep(0.1)
    assert len(toasts(env)) == 1
    assert "authentication_failed" in context(run_registered("UserPromptSubmit", prompt()))

