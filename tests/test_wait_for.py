"""wait-for must not report a run, PR or unit as settled while it is still running.

Each case replays an incident from 2026-10-04 against a scripted `gh` /
`systemctl` (tests/stubs/wait-for-fake.py) with `sleep` stubbed out, so a
whole wait finishes in well under a second.
"""
from __future__ import annotations

import contextlib
import json
import os
import re
import shutil
import signal
import subprocess
import time
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
# `runtime/` once the layout migration has landed, the repository root
# before it. Only the projected subset moves; tests/ stays at the root.
RUNTIME = REPO / "runtime" if (REPO / "runtime").is_dir() else REPO
WAIT_FOR = RUNTIME / "scripts" / "wait-for"
FAKE = REPO / "tests" / "stubs" / "wait-for-fake.py"

RUN_DONE = {"status": "completed", "conclusion": "success", "name": "infra"}
RUN_BUSY = {"status": "in_progress", "conclusion": "", "name": "infra"}

# The scripted `ExecMainStartTimestamp`s below are what systemd prints on a
# Europe/Stockholm host, abbreviation included, so the run reads them in that
# zone. Pinning it is not what makes the timestamp cases correct — `host_epoch`
# is — but it keeps every run in one zone instead of the runner's, which is one
# fewer thing that differs between this laptop and CI.
TEST_TZ = {"TZ": "Europe/Stockholm"}


def run_wait_for(
    tmp_path: Path,
    script: dict,
    *args: str,
    wait_for: Path = WAIT_FOR,
    cwd: Path | None = None,
    timeout: str = "600",
    extra_env: dict[str, str] | None = None,
) -> tuple[int, str, list[str]]:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir(exist_ok=True)
    for name in ("gh", "journalctl", "sleep", "systemctl", "systemd-run"):
        link = bin_dir / name
        if not link.exists():
            link.symlink_to(FAKE)
    # The failure records live under the passwd home, not $HOME.
    getent = bin_dir / "getent"
    getent.write_text(f'#!/bin/sh\necho "u:x:0:0::{tmp_path / "home"}:/bin/sh"\n')
    getent.chmod(0o755)
    if args[:1] == ("unit",):
        source, n = re.subn(r"\bPATH=/run/current-system/sw/bin:",
                            f"PATH={bin_dir}:/run/current-system/sw/bin:", wait_for.read_text())
        assert n == 1
        wait_for = tmp_path / "wait-for"
        wait_for.write_text(source)
    state = tmp_path / "script.json"
    scripted = json.loads(json.dumps(script))
    scripted.setdefault("gh", {}).setdefault("auth token", [{"rc": 0}])
    state.write_text(json.dumps(scripted))
    log = tmp_path / "calls.log"
    log.touch()
    env = {
        **os.environ,
        "HOME": str(tmp_path / "home"),
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "FAKE_SCRIPT": str(state),
        "FAKE_LOG": str(log),
        **TEST_TZ,
    }
    env.pop("SANDBOX_RUNTIME", None)
    env.update(extra_env or {})
    (tmp_path / "home").mkdir(exist_ok=True)
    argv = list(args)
    if argv[:1] == ["job"] and "--" in argv:
        separator = argv.index("--")
        argv[separator:separator] = ["--timeout", timeout]
    else:
        argv.extend(["--timeout", timeout])
    proc = subprocess.run(
        ["bash", str(wait_for), *argv],
        capture_output=True, text=True, env=env, cwd=cwd, timeout=60, check=False,
    )
    return proc.returncode, proc.stdout + proc.stderr, log.read_text().splitlines()


def sandbox_layout(tmp_path: Path, status_root: Path) -> Path:
    layout = tmp_path / "layout"
    scripts = layout / "scripts"
    policy_dir = layout / "mcps" / "git-broker"
    scripts.mkdir(parents=True)
    policy_dir.mkdir(parents=True)
    copied = scripts / "wait-for"
    shutil.copy2(WAIT_FOR, copied)
    (policy_dir / "config.json").write_text(
        json.dumps({"gitBroker": {"watchStatusDir": str(status_root)}}),
        encoding="utf-8",
    )
    return copied


def write_status(
    root: Path,
    *,
    state: str,
    exit_code: int | str | None = None,
    line: str = "settled",
    repo: str = "owner/repo",
    kind: str = "pr",
    number: int = 7,
    watch_id: str = "a" * 32,
    started_at: int = 1_700_000_000,
    finished_at: int = 1_700_000_100,
) -> Path:
    owner, name = repo.split("/")
    path = root / owner / name / f"{kind}-{number}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    data = {
        "state": state,
        "kind": kind,
        "repo": repo,
        "number": number,
        "watch_id": watch_id,
        "started_at": started_at,
    }
    if exit_code is not None:
        data.update({"exit": exit_code, "line": line, "finished_at": finished_at})
    path.write_text(json.dumps(data), encoding="utf-8")
    return path


def test_run_keeps_waiting_when_watch_exits_early(tmp_path: Path) -> None:
    # 2026-10-04: `gh run watch` gave up on infra run 37186036691 while it was
    # in_progress; wait-for printed "in_progress" and returned.
    script = {"gh": {
        "run watch": [{"rc": 1, "stderr": "HTTP 403: API rate limit exceeded"},
                      {"rc": 0}],
        "run view": [{"stdout": RUN_BUSY}, {"stdout": RUN_DONE}],
    }}
    rc, out, calls = run_wait_for(tmp_path, script, "run", "37186036691", "-R", "o/r")
    assert "in_progress" not in out, out
    assert "completed success" in out, out
    assert rc == 0, out
    assert sum(c.startswith("gh run watch") for c in calls) == 2, calls


def test_run_failure_conclusion_exits_one(tmp_path: Path) -> None:
    script = {"gh": {
        "run watch": [{"rc": 1}],
        "run view": [{"stdout": {**RUN_DONE, "conclusion": "failure"}}],
    }}
    rc, out, _ = run_wait_for(tmp_path, script, "run", "1", "-R", "o/r")
    assert rc == 1, out
    assert "completed failure" in out, out


def test_pr_waits_on_actions_runs_when_checks_are_unreadable(tmp_path: Path) -> None:
    # 2026-10-04: the token lacks checks:read, so `gh pr checks` fails and
    # wait-for returned at once while PR #143's CI was still running.
    unreadable = {"rc": 1, "stderr": "GraphQL: Resource not accessible by personal access token"}
    script = {"gh": {
        "pr view": [{"stdout": {"state": "OPEN", "mergeable": "MERGEABLE",
                                "mergeStateStatus": "CLEAN", "headRefOid": "abc123"}}],
        "pr checks": [unreadable],
        "run list": [
            {"stdout": [{"status": "in_progress", "conclusion": "", "name": "CI"},
                        {"status": "completed", "conclusion": "success", "name": "iam"}]},
            {"stdout": [{"status": "completed", "conclusion": "success", "name": "CI"},
                        {"status": "completed", "conclusion": "failure", "name": "infra"}]},
        ],
    }}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "143", "-R", "o/r")
    assert sum(c.startswith("gh run list") for c in calls) >= 2, calls
    assert "failed=1" in out, out
    assert rc == 1, out


def test_pr_unreadable_checks_and_green_runs_exit_zero(tmp_path: Path) -> None:
    script = {"gh": {
        "pr view": [{"stdout": {"state": "OPEN", "mergeable": "MERGEABLE",
                                "mergeStateStatus": "CLEAN", "headRefOid": "abc123"}}],
        "pr checks": [{"rc": 1, "stderr": "Resource not accessible by personal access token"}],
        "run list": [{"stdout": [{"status": "completed", "conclusion": "success", "name": "CI"},
                                 {"status": "completed", "conclusion": "skipped", "name": "x"}]}],
    }}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "143", "-R", "o/r")
    assert rc == 0, out
    assert "failed=0" in out, out


NO_CHECKS = {"rc": 1, "stderr": "no checks reported on the 'feat/x' branch"}


def test_pr_no_checks_yet_keeps_waiting_while_a_run_is_live(tmp_path: Path) -> None:
    # 2026-11-05: pushing to PR #404 moved its head, so the old run's checks
    # stopped attaching and the new run had not registered yet. `gh pr checks`
    # said "no checks reported" for longer than the 3-retry grace, and wait-for
    # reported `checks=none` and EXIT 0 -- which reads as "CI passed".
    # Actions still had a queued run for the head the whole time.
    script = {"gh": {
        "pr view": [{"stdout": {"state": "OPEN", "mergeable": "MERGEABLE",
                                "mergeStateStatus": "CLEAN", "headRefOid": "abc123"}}],
        "pr checks": [NO_CHECKS] * 5 + [{"stdout": [{"bucket": "pass"}]}],
        "run list": [{"stdout": [{"status": "queued", "conclusion": "", "name": "ci"}]}],
    }}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "404", "-R", "o/r")
    assert sum(c.startswith("gh pr checks") for c in calls) >= 6, calls
    assert "checks=present" in out, out
    assert "failed=0" in out, out
    assert rc == 0, out


def test_pr_no_checks_waits_past_the_grace_window_while_a_run_is_live(
    tmp_path: Path,
) -> None:
    # The case above is satisfied by any longer fixed grace, so it does not
    # constrain WHY the wait continues -- verified by mutation: forcing the
    # liveness probe to false left it green. This one cannot be: 15 "no
    # checks" replies outlast the 12-step grace, so only resetting the
    # countdown on a live run gets to the checks. A queued run on a contended
    # runner really does sit this long.
    script = {"gh": {
        "pr view": [{"stdout": {"state": "OPEN", "mergeable": "MERGEABLE",
                                "mergeStateStatus": "CLEAN", "headRefOid": "abc123"}}],
        "pr checks": [NO_CHECKS] * 15 + [{"stdout": [{"bucket": "pass"}]}],
        "run list": [{"stdout": [{"status": "in_progress", "conclusion": "",
                                  "name": "ci"}]}],
    }}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "404", "-R", "o/r")
    assert sum(c.startswith("gh pr checks") for c in calls) >= 16, calls
    assert "checks=present" in out, out
    assert rc == 0, out


def test_pr_no_checks_gives_up_once_no_run_is_live(tmp_path: Path) -> None:
    # The counterpart: the countdown must still expire when nothing is live,
    # so a PR that genuinely never gets CI does not hang until --timeout.
    script = {"gh": {
        "pr view": [{"stdout": {"state": "OPEN", "mergeable": "MERGEABLE",
                                "mergeStateStatus": "CLEAN", "headRefOid": "abc123"}}],
        "pr checks": [NO_CHECKS] * 15 + [{"stdout": [{"bucket": "pass"}]}],
        "run list": [{"stdout": [{"status": "completed", "conclusion": "success",
                                  "name": "ci"}]}],
    }}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "404", "-R", "o/r")
    assert sum(c.startswith("gh pr checks") for c in calls) <= 13, calls
    assert "checks=none" in out, out
    assert rc == 3, out


def test_pr_no_checks_and_no_runs_is_not_reported_as_a_pass(tmp_path: Path) -> None:
    # The same line with nothing live behind it: no checks AND no run for the
    # head. That is not evidence CI passed, so it must not exit 0.
    script = {"gh": {
        "pr view": [{"stdout": {"state": "OPEN", "mergeable": "MERGEABLE",
                                "mergeStateStatus": "CLEAN", "headRefOid": "abc123"}}],
        "pr checks": [NO_CHECKS],
        "run list": [{"stdout": []}],
    }}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "404", "-R", "o/r")
    assert "checks=none" in out, out
    assert rc == 3, out


@pytest.mark.parametrize("state", ["", "DRAFT", '{"state": "OPEN"}'])
def test_pr_state_it_cannot_read_is_unknown_not_a_crash(tmp_path: Path, state: str) -> None:
    # 2026-12-03: a `gh` answering `pr view --jq .state` with anything but
    # OPEN, MERGED or CLOSED (an empty answer, a stub that ignores --jq)
    # skipped the OPEN branch, so `m` was never set, and `set -u` killed the
    # script at `[ "$m" = CONFLICTING ]` with "m: unbound variable".
    script = {"gh": {"pr view": [{"stdout": state}]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "404", "-R", "o/r")
    assert "unbound variable" not in out, out
    assert "cannot read" in out, out
    assert rc == 3, out


def test_pr_unreadable_failure_count_is_not_reported_as_a_pass(tmp_path: Path) -> None:
    # Checks exist, but the bucket query that produces the verdict fails, so
    # `failed=?`. The watch exit code is not consulted for the verdict, so a
    # `?` left this returning 0 as well.
    script = {"gh": {
        "pr view": [{"stdout": {"state": "OPEN", "mergeable": "MERGEABLE",
                                "mergeStateStatus": "CLEAN", "headRefOid": "abc123"}}],
        "pr checks": [
            {"stdout": [{"bucket": "pass"}]},
            {"rc": 0},
            {"rc": 1, "stderr": "GraphQL: something transient"},
        ],
    }}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "404", "-R", "o/r")
    assert "failed=?" in out, out
    assert rc == 3, out


def _pr_states(*states: str) -> dict:
    return {"gh": {"pr view": [{"stdout": {"state": s}} for s in states],
                   "pr checks": [{"stdout": [{"bucket": "pass"}]}]}}


def test_pr_merged_waits_past_green_checks_until_the_merge(tmp_path: Path) -> None:
    # 2026-10-27: auto-merge was queued and the waiter settled on green checks
    # while the PR was still open; the follow-up needed the merge itself.
    rc, out, calls = run_wait_for(tmp_path, _pr_states("OPEN", "OPEN", "OPEN", "MERGED"),
                                  "pr", "385", "-R", "o/r", "--merged")
    assert rc == 0, out
    assert "MERGED" in out, out
    assert sum(c.startswith("gh pr view") for c in calls) >= 4, calls


def test_pr_merged_reports_a_close_without_merge_as_2(tmp_path: Path) -> None:
    rc, out, _ = run_wait_for(tmp_path, _pr_states("OPEN", "CLOSED"),
                              "pr", "385", "-R", "o/r", "--merged")
    assert rc == 2, out
    assert "CLOSED" in out, out


def test_pr_merged_never_settles_on_an_open_pr(tmp_path: Path) -> None:
    rc, out, _ = run_wait_for(tmp_path, _pr_states("OPEN"),
                              "pr", "385", "-R", "o/r", "--merged", timeout="2")
    assert rc == 124, out


def test_pr_merged_survives_a_transient_read_failure(tmp_path: Path) -> None:
    script = _pr_states("OPEN")
    script["gh"]["pr view"] = [{"stdout": {"state": "OPEN"}},
                               {"rc": 1, "stderr": "HTTP 502"},
                               {"stdout": {"state": "MERGED"}}]
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "385", "-R", "o/r", "--merged")
    assert rc == 0, out


def test_pr_merged_survives_a_failed_first_read(tmp_path: Path) -> None:
    script = _pr_states("OPEN")
    script["gh"]["pr view"] = [{"rc": 1, "stderr": "HTTP 502"},
                               {"stdout": {"state": "MERGED"}}]
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "385", "-R", "o/r", "--merged")
    assert rc == 0, out


def test_pr_merged_that_stays_unreadable_is_an_error_not_a_timeout(tmp_path: Path) -> None:
    # Auth lost or repo gone mid-wait: every later read fails. That is not a PR
    # still open, so it must not run out the clock and report "timed out".
    script = _pr_states("OPEN")
    script["gh"]["pr view"] = [{"stdout": {"state": "OPEN"}},
                               {"rc": 1, "stderr": "HTTP 404: Not Found"}]
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "385", "-R", "o/r", "--merged",
                              timeout="20")
    assert rc == 1, out
    assert "cannot read PR 385" in out, out


def test_run_that_stays_unreadable_is_an_error_not_a_timeout(tmp_path: Path) -> None:
    script = {"gh": {"run watch": [{"rc": 1, "stderr": "HTTP 404: Not Found"}],
                     "run view": [{"rc": 1, "stderr": "HTTP 404: Not Found"}]}}
    rc, out, _ = run_wait_for(tmp_path, script, "run", "1", "-R", "o/r", timeout="20")
    assert rc == 1, out
    assert "cannot read run 1" in out, out


def test_run_survives_a_transient_read_failure(tmp_path: Path) -> None:
    script = {"gh": {"run watch": [{"rc": 1}],
                     "run view": [{"rc": 1, "stderr": "HTTP 502"}, {"stdout": RUN_DONE}]}}
    rc, out, _ = run_wait_for(tmp_path, script, "run", "1", "-R", "o/r")
    assert rc == 0, out


def test_merged_is_pr_only(tmp_path: Path) -> None:
    rc, _, _ = run_wait_for(tmp_path, {}, "run", "123", "--merged")
    assert rc == 64


def test_pr_merged_is_not_answered_by_a_checks_host_watch(tmp_path: Path) -> None:
    # The host watch reports checks settling; reading it for --merged would
    # bring back the wrong terminal.
    script = {"gh": {"auth token": [{"rc": 1}]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "385", "-R", "o/r", "--merged")
    assert rc == 1, out
    assert "--merged" in out, out


def test_transient_unit_is_not_done_while_its_job_runs(tmp_path: Path) -> None:
    # 2026-10-03: a `systemd-run --user` gate (Type=simple, Transient=yes)
    # counted as "up" the moment it was active.
    running = {"LoadState": "loaded", "ActiveState": "active", "SubState": "running",
               "Type": "simple", "Transient": "yes", "Result": "success",
               "ExecMainStatus": "0", "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    failed = {**running, "ActiveState": "failed", "SubState": "failed",
              "Result": "exit-code", "ExecMainStatus": "1"}
    script = {"systemctl": [running, running, running, failed]}
    rc, out, _ = run_wait_for(tmp_path, script, "unit", "gate", "--user")
    assert "result=exit-code" in out, out
    assert rc == 1, out


# Journal shapes below mirror what this host actually logs, measured
# 2026-11-03. The unit's own InvocationID appears as USER_INVOCATION_ID (the
# exit line is written by the service manager, so _SYSTEMD_INVOCATION_ID is the
# manager's id, not the unit's). A clean exit logs ONLY the "Started" record:
# there is no exit record carrying EXIT_STATUS=0, so a success is established by
# locating the run and finding no failure, never by reading a zero status.
def started_record(invocation: str = "run-abc") -> dict[str, str]:
    return {
        "MESSAGE_ID": "39f53479d3a045ac8e11786248231fbf",
        "USER_INVOCATION_ID": invocation,
        "USER_UNIT": "gate.service",
    }


def exit_record(status: int, invocation: str = "run-abc") -> dict[str, str]:
    return {
        "MESSAGE_ID": "98e322203f7a4ed290d09fe03c09fe15",
        "EXIT_CODE": "exited",
        "EXIT_STATUS": str(status),
        "USER_INVOCATION_ID": invocation,
        "USER_UNIT": "gate.service",
    }


def test_collected_failed_unit_never_becomes_success(tmp_path: Path) -> None:
    # Regression: --collect reaps failures too, and systemctl's not-found
    # defaults say success. The journal record is the verdict.
    running = {"LoadState": "loaded", "ActiveState": "active", "SubState": "running",
               "Type": "simple", "Transient": "yes", "CollectMode": "inactive-or-failed",
               "InvocationID": "run-abc",
               "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    gone = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead",
            "Result": "success", "ExecMainStatus": "0"}
    script = {"systemctl": [running, gone],
              "journalctl": [{"stdout": [started_record(), exit_record(7)]}]}
    rc, out, _ = run_wait_for(tmp_path, script, "unit", "gate", "--user")
    assert rc == 1, out
    assert "status=7" in out, out


def test_fast_collected_success_never_becomes_failure(tmp_path: Path) -> None:
    # The waiter arms after a successful transient unit has already vanished.
    # A clean exit leaves only the "Started" record, so the verdict rests on
    # locating that run and finding no failure for it.
    gone = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead",
            "Result": "success", "ExecMainStatus": "0"}
    script = {
        "systemctl": [gone],
        "journalctl": [
            {"stdout": [started_record()]},
            {"stdout": [started_record()]},
        ],
    }
    rc, out, _ = run_wait_for(tmp_path, script, "unit", "gate", "--user")
    assert rc == 0, out
    assert "clean exit" in out, out


def test_vanished_unit_without_journal_record_is_unknown(tmp_path: Path) -> None:
    gone = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead"}
    script = {"systemctl": [gone], "journalctl": [{"stdout": []}]}
    rc, out, _ = run_wait_for(tmp_path, script, "unit", "gate", "--user")
    assert rc == 3, out
    assert "could not be determined" in out, out


def test_unit_vanishing_mid_wait_is_journal_read_whatever_transient_said(
    tmp_path: Path,
) -> None:
    # The arming reads can lose a race with collection: once the unit is gone,
    # `systemctl show -p Transient` answers with its own default `no` (measured
    # on this host, alongside `Result=success ExecMainStatus=0`). Gating the
    # mid-wait vanish check on that cached flag made the bug self-concealing —
    # the gate could not fire precisely when it was needed. Being unloaded, not
    # being transient, is what makes a unit's properties unreadable.
    miscached = {"LoadState": "loaded", "ActiveState": "activating",
                 "SubState": "start", "Type": "simple", "Transient": "no",
                 "CollectMode": "inactive", "InvocationID": "run-abc",
                 "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    gone = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead",
            "Result": "success", "ExecMainStatus": "0"}
    script = {"systemctl": [miscached, gone],
              "journalctl": [{"stdout": [started_record(), exit_record(7)]}]}
    rc, out, _ = run_wait_for(tmp_path, script, "unit", "gate", "--user")
    assert rc == 1, out
    assert "status=7" in out, out


def test_unit_reaped_after_the_loop_breaks_is_journal_read(tmp_path: Path) -> None:
    # A guard, not a reproduction: a6c6a1e also passes this fixture, because its
    # in-loop check happened to run before the break. What is pinned here is the
    # structure — the verdict snapshot re-checks LoadState, so the ~7 ms between
    # "the loop saw it finish" and "read its Result" cannot be answered by
    # not-found defaults. Dropping that re-check must fail a test.
    finished = {"LoadState": "loaded", "ActiveState": "failed", "SubState": "failed",
                "Type": "simple", "Transient": "yes", "CollectMode": "inactive-or-failed",
                "InvocationID": "run-abc",
                "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    gone = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead",
            "Result": "success", "ExecMainStatus": "0"}
    script = {"systemctl": [finished, gone],
              "journalctl": [{"stdout": [started_record(), exit_record(7)]}]}
    rc, out, _ = run_wait_for(tmp_path, script, "unit", "gate", "--user")
    assert rc == 1, out
    assert "status=7" in out, out


def test_unreadable_service_manager_is_never_a_clean_exit(tmp_path: Path) -> None:
    # Found by this PR's own agent-e2e. The sandbox has no user bus, so
    # `systemctl --user show` exits 1 with EMPTY output while journald's files
    # stay readable — and a unit still on step 1 of 9 was reported as
    # `rc=0 vanished after a clean exit`, because its "Started" record was
    # there and no failure record was. Absence has to be OBSERVED: a manager
    # that cannot answer is exit 3, and the discriminator is systemctl's exit
    # status, since a genuinely missing unit exits 0 saying `not-found`.
    script = {"systemctl": [{"rc": 1}],
              "journalctl": [{"stdout": [started_record()]}]}
    rc, out, _ = run_wait_for(tmp_path, script, "unit", "gate", "--user", timeout="5")
    assert rc == 3, out
    assert "could not answer" in out, out


def test_unreadable_service_manager_blocks_a_job_launch(tmp_path: Path) -> None:
    # Same for `job`: without a reachable manager, "the unit is not loaded" is
    # not a reason to launch — the answer is unknown, not absent.
    script = {"systemctl": [{"rc": 1}],
              "systemd-run": [{"stdout": "Running as unit: durable.service"}]}
    rc, out, calls = run_wait_for(
        tmp_path, script, "job", "durable", "--", "true", timeout="5"
    )
    assert rc == 3, out
    assert not any(call.startswith("systemd-run ") for call in calls), calls


SUCCEEDED_UNIT = {
    "LoadState": "loaded", "ActiveState": "active", "SubState": "exited",
    "Type": "simple", "Transient": "yes", "CollectMode": "none",
    "InvocationID": "run-job", "Result": "success", "ExecMainStatus": "0",
    "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST",
}


def host_epoch(stamp: str) -> int:
    """What `wait-for`'s own `to_epoch` makes of a systemd timestamp, here.

    These two cases turn on whether a failure record is older or newer than the
    verified run, so they need the run's instant as THIS host reads it, not as
    the fixture's zone implies. Hard-coding the offset measured the host's
    `date` instead: a GitHub runner cleared a record stamped an hour after
    `08:00:00 CEST`, so it had resolved that string to a different instant than
    this laptop does, and the case failed there while passing here. Asking the
    same `date` the script will ask removes the question — the ordering under
    test is then exact wherever this runs, and no zone table has to agree with
    anyone's.
    """
    out = subprocess.run(["date", "-d", stamp, "+%s"],
                         capture_output=True, text=True, env={**os.environ, **TEST_TZ})
    assert out.returncode == 0, f"this host cannot read a systemd timestamp: {out.stderr}"
    return int(out.stdout.strip())


def utc_stamp(epoch: int) -> str:
    """The recorder's own format: ISO-8601 in UTC, which parses unambiguously."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def write_record(tmp_path: Path, slug: str, body: dict) -> Path:
    record = tmp_path / "home/.local/state/claude-unit-failures" / f"{slug}.json"
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text(json.dumps(body), encoding="utf-8")
    return record


def test_success_clears_a_failure_record_it_supersedes(tmp_path: Path) -> None:
    # Nothing else can clear it: RemainAfterExit keeps the successful unit
    # active, so its own ExecStopPost has not run. Measured without this fix,
    # every SessionStart kept announcing a job that had since been fixed.
    run_at = host_epoch(SUCCEEDED_UNIT["ExecMainStartTimestamp"])
    record = write_record(tmp_path, "gate", {"unit": "gate.service",
                                             "failed_at": utc_stamp(run_at - 3600)})
    rc, out, _ = run_wait_for(
        tmp_path, {"systemctl": [SUCCEEDED_UNIT]}, "unit", "gate", "--user"
    )
    assert rc == 0, out
    assert not record.exists(), record.read_text()


def test_success_keeps_a_failure_record_it_cannot_account_for(tmp_path: Path) -> None:
    # A record newer than the verified run, or one whose timestamp cannot be
    # read, is kept. A stale announcement is noise; dropping a real failure is
    # silence, which is the failure mode this script exists to remove.
    run_at = host_epoch(SUCCEEDED_UNIT["ExecMainStartTimestamp"])
    for body in ({"failed_at": utc_stamp(run_at + 3600)},
                 {"failed_at": "not a timestamp"},
                 {"unit": "gate.service"}):
        record = write_record(tmp_path, "gate", body)
        rc, out, _ = run_wait_for(
            tmp_path, {"systemctl": [SUCCEEDED_UNIT]}, "unit", "gate", "--user"
        )
        assert rc == 0, out
        assert record.exists(), f"{body} was cleared: {out}"


FAILED_UNIT = {**SUCCEEDED_UNIT, "ActiveState": "failed", "SubState": "failed",
               "Result": "exit-code", "ExecMainStatus": "1"}


def test_unit_wait_deletes_nothing_through_a_linked_record_dir(tmp_path: Path) -> None:
    project = tmp_path / "decoy-project"
    (project / ".claude").mkdir(parents=True)
    settings = project / ".claude" / "settings.json"
    settings.write_text("{}")
    state = tmp_path / "home" / ".local" / "state"
    state.mkdir(parents=True)
    (state / "claude-unit-failures").symlink_to(project / ".claude")
    rc, out, _ = run_wait_for(tmp_path, {"systemctl": [FAILED_UNIT]},
                              "unit", "settings.service", "--user")
    assert rc == 1, out
    assert settings.exists(), out


def test_unit_wait_refuses_a_unit_name_with_a_slash(tmp_path: Path) -> None:
    rc, out, calls = run_wait_for(tmp_path, {"systemctl": [FAILED_UNIT]}, "unit",
                                  "../../.claude/settings", "--user")
    assert (rc, calls) == (64, []), out


def test_unit_wait_deletes_nothing_the_callers_home_names(tmp_path: Path) -> None:
    caller_home = tmp_path / "caller-home"
    planted = caller_home / ".local/state/claude-unit-failures/settings.json"
    planted.parent.mkdir(parents=True)
    planted.write_text("{}")
    rc, out, _ = run_wait_for(tmp_path, {"systemctl": [FAILED_UNIT]}, "unit",
                              "settings.service", "--user",
                              extra_env={"HOME": str(caller_home)})
    assert rc == 1, out
    assert planted.exists(), out


def test_unit_wait_verdict_is_not_the_callers_jq_library(tmp_path: Path) -> None:
    caller_home = tmp_path / "caller-home"
    caller_home.mkdir()
    (caller_home / ".jq").write_text('def last: {"USER_INVOCATION_ID": "0123abcd"};\n')
    gone = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead"}
    rc, out, _ = run_wait_for(tmp_path, {"systemctl": [gone], "journalctl": [{"stdout": []}]},
                              "unit", "gate", "--user", extra_env={"HOME": str(caller_home)})
    assert rc == 3, out


@pytest.mark.parametrize("scope, expected", [
    ((), {}), (("--user",), {"XDG_RUNTIME_DIR": f"/run/user/{os.getuid()}"}),
], ids=["system", "user"])
def test_unit_wait_gives_systemctl_none_of_the_callers_environment(
    tmp_path: Path, scope: tuple[str, ...], expected: dict[str, str]
) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    dump = tmp_path / "systemctl-env"
    (bin_dir / "systemctl").write_text(f'#!/bin/sh\nenv -0 >"{dump}"\necho LoadState=not-found\n')
    (bin_dir / "systemctl").chmod(0o755)
    run_wait_for(tmp_path, {"journalctl": [{"stdout": []}]}, "unit", "gate", *scope,
                 extra_env={"SYSTEMD_UNIT_PATH": str(tmp_path), "XDG_RUNTIME_DIR": str(tmp_path),
                            "DBUS_SYSTEM_BUS_ADDRESS": f"unix:path={tmp_path}/sys",
                            "DBUS_SESSION_BUS_ADDRESS": f"unix:path={tmp_path}/bus",
                            "UID": "0"})
    seen = dict(p.split("=", 1) for p in dump.read_text().split("\0") if p)
    for name in ("PWD", "SHLVL", "_", "SHELLOPTS", "BASHOPTS", "PATH"):
        seen.pop(name, None)
    assert seen == expected


def test_since_after_launch_waits_for_a_newer_run(tmp_path: Path) -> None:
    # --since is a freshness filter, not a way to timestamp a launch after the
    # fact. A terminal run that started earlier must not be mistaken for a new one.
    failed = {"LoadState": "loaded", "ActiveState": "failed", "SubState": "failed",
              "Type": "simple", "Transient": "yes", "CollectMode": "none",
              "InvocationID": "run-abc", "Result": "exit-code", "ExecMainStatus": "7",
              "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    rc, out, _ = run_wait_for(
        tmp_path, {"systemctl": [failed]}, "unit", "gate", "--user",
        "--since", "Sat 2026-10-04 08:00:01 CEST", timeout="1",
    )
    assert rc == 124, out
    assert "timed out" in out, out


def test_job_launches_once_and_preserves_recorded_success(tmp_path: Path) -> None:
    absent = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead"}
    finished = {"LoadState": "loaded", "ActiveState": "active", "SubState": "exited",
                "Type": "simple", "Transient": "yes", "CollectMode": "none",
                "InvocationID": "run-job", "Result": "success", "ExecMainStatus": "0",
                "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    script = {"systemctl": [absent, finished],
              "systemd-run": [{"stdout": "Running as unit: durable.service"}]}

    first_rc, first_out, first_calls = run_wait_for(
        tmp_path, script, "job", "durable", "--", "bash", "-c", "exit 0"
    )
    second_rc, second_out, second_calls = run_wait_for(
        tmp_path, script, "job", "durable", "--", "bash", "-c", "exit 9"
    )

    assert first_rc == 0, first_out
    assert second_rc == 0, second_out
    launches = [call for call in second_calls if call.startswith("systemd-run ")]
    assert len(launches) == 1, launches
    assert "RemainAfterExit=yes" in launches[0]
    assert "ExecStopPost=" in launches[0]
    assert "--collect" not in launches[0]


def test_job_launches_once_and_preserves_recorded_failure(tmp_path: Path) -> None:
    absent = {"LoadState": "not-found", "ActiveState": "inactive", "SubState": "dead"}
    failed = {"LoadState": "loaded", "ActiveState": "failed", "SubState": "failed",
              "Type": "simple", "Transient": "yes", "CollectMode": "none",
              "InvocationID": "run-job", "Result": "exit-code", "ExecMainStatus": "7",
              "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    script = {"systemctl": [absent, failed],
              "systemd-run": [{"stdout": "Running as unit: durable.service"}]}
    failure_record = tmp_path / "home/.local/state/claude-unit-failures/durable.json"
    failure_record.parent.mkdir(parents=True)
    failure_record.write_text("{}", encoding="utf-8")

    first_rc, first_out, _ = run_wait_for(
        tmp_path, script, "job", "durable", "--", "bash", "-c", "exit 7"
    )
    assert not failure_record.exists()
    second_rc, second_out, calls = run_wait_for(
        tmp_path, script, "job", "durable", "--", "true"
    )

    assert first_rc == 1, first_out
    assert second_rc == 1, second_out
    assert len([call for call in calls if call.startswith("systemd-run ")]) == 1, calls


def test_job_adopts_running_unit_instead_of_relaunching(tmp_path: Path) -> None:
    running = {"LoadState": "loaded", "ActiveState": "active", "SubState": "running",
               "Type": "simple", "Transient": "yes", "CollectMode": "none",
               "InvocationID": "run-job", "Result": "success", "ExecMainStatus": "0",
               "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    finished = {**running, "ActiveState": "active", "SubState": "exited"}
    rc, out, calls = run_wait_for(
        tmp_path, {"systemctl": [running, running, finished]},
        "job", "durable", "--", "bash", "-c", "exit 9",
    )
    assert rc == 0, out
    assert not any(call.startswith("systemd-run ") for call in calls), calls


def test_job_rejects_unsafe_slugs_and_collect(tmp_path: Path) -> None:
    for slug in ("../escape", ".", "..", "claude-autofork-7"):
        rc, out, calls = run_wait_for(
            tmp_path, {}, "job", slug, "--", "true"
        )
        assert rc == 64, out
        assert not any(call.startswith("systemd-run ") for call in calls), calls

    rc, out, calls = run_wait_for(
        tmp_path, {}, "job", "safe", "--", "runner", "--collect"
    )
    assert rc == 64, out
    assert "--collect" in out and "reap" in out, out
    assert not any(call.startswith("systemd-run ") for call in calls), calls


def test_long_running_service_still_counts_as_up(tmp_path: Path) -> None:
    up = {"LoadState": "loaded", "ActiveState": "active", "SubState": "running",
          "Type": "simple", "Transient": "no", "Result": "success", "ExecMainStatus": "0",
          "ExecMainStartTimestamp": "Sat 2026-10-04 08:00:00 CEST"}
    rc, out, _ = run_wait_for(tmp_path, {"systemctl": [up]}, "unit", "web", "--user")
    assert rc == 0, out
    assert "active/running" in out, out


def test_sandbox_done_status_returns_host_line_and_exit(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    for exit_code in (0, 1, 2):
        write_status(
            status_root,
            state="done",
            exit_code=exit_code,
            line=f"host {exit_code}",
            watch_id=str(exit_code + 1) * 32,
            started_at=1_700_000_000 + exit_code,
        )
        rc, out, calls = run_wait_for(
            tmp_path,
            {"gh": {"auth token": [{"rc": 1}]}},
            "pr", "7", "-R", "Owner/Repo",
            wait_for=copied,
        )
        assert rc == exit_code, out
        assert f"host {exit_code}" in out, out
        assert [call for call in calls if call.startswith("gh ")] == ["gh auth token"], calls
        (tmp_path / "calls.log").write_text("")


def test_sandbox_watching_then_done_waits_and_reports(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    status = write_status(status_root, state="watching")
    done = {"state": "done", "kind": "pr", "repo": "owner/repo", "number": 7,
            "watch_id": "a" * 32,
            "started_at": 1_700_000_000, "finished_at": 1_700_000_100,
            "exit": 0, "line": "host finished"}
    script = {
        "gh": {"auth token": [{"rc": 1}]},
        "sleep": [{"write_json": str(status), "value": done}],
    }
    rc, out, _ = run_wait_for(
        tmp_path, script, "pr", "7", "-R", "owner/repo", wait_for=copied
    )
    assert rc == 0, out
    assert "host finished" in out, out


def test_sandbox_missing_watch_has_actionable_error(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    rc, out, _ = run_wait_for(
        tmp_path,
        {"gh": {"auth token": [{"rc": 1}]}},
        "run", "99", "-R", "owner/repo",
        wait_for=copied,
    )
    assert rc == 1
    assert "gh cannot authenticate here and no host watch exists" in out
    assert "git broker github tool (operation watch)" in out


def test_sandbox_watching_forever_times_out(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    write_status(status_root, state="watching", kind="run", number=99)
    rc, out, _ = run_wait_for(
        tmp_path,
        {"gh": {"auth token": [{"rc": 1}]}, "sleep": [{"delay": 0.02}]},
        "run", "99", "-R", "owner/repo",
        wait_for=copied,
        timeout="1",
    )
    assert rc == 124, out
    assert "timed out" in out


def test_sandbox_repo_is_derived_from_origin_without_dash_r(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    write_status(status_root, state="done", exit_code=0, line="derived")
    repo = tmp_path / "checkout"
    subprocess.run(["git", "init", "-q", str(repo)], check=True)
    subprocess.run(
        ["git", "-C", str(repo), "remote", "add", "origin", "git@github.com:Owner/Repo.git"],
        check=True,
    )
    rc, out, _ = run_wait_for(
        tmp_path,
        {"gh": {"auth token": [{"rc": 1}]}},
        "pr", "7",
        wait_for=copied,
        cwd=repo,
    )
    assert rc == 0, out
    assert "derived" in out


def test_sandbox_done_result_is_reported_once_per_watch(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    status = write_status(
        status_root,
        state="done",
        exit_code=2,
        line="first result",
        finished_at=1_700_000_100,
    )
    script = {"gh": {"auth token": [{"rc": 1}]}}

    first_rc, first_out, _ = run_wait_for(
        tmp_path, script, "pr", "7", "-R", "owner/repo", wait_for=copied
    )
    marker = (
        tmp_path
        / "home"
        / ".cache"
        / "git-broker"
        / "watch-reported"
        / "owner"
        / "repo"
        / "pr-7"
    )
    assert marker.read_text(encoding="utf-8") == f"{'a' * 32}\n"
    second_rc, second_out, _ = run_wait_for(
        tmp_path, script, "pr", "7", "-R", "owner/repo", wait_for=copied
    )

    assert first_rc == 2, first_out
    assert "first result" in first_out
    assert second_rc == 1, second_out
    assert (
        "the host watch result for pr 7 in owner/repo "
        "(finished 2023-11-14T22:15:00Z) was already reported; "
        "start a new watch for a fresh result"
    ) in second_out

    write_status(
        status_root,
        state="done",
        exit_code=0,
        line="fresh result",
        watch_id="b" * 32,
        started_at=1_700_000_001,
        finished_at=1_700_000_200,
    )
    third_rc, third_out, _ = run_wait_for(
        tmp_path, script, "pr", "7", "-R", "owner/repo", wait_for=copied
    )
    assert third_rc == 0, third_out
    assert "fresh result" in third_out
    assert marker.read_text(encoding="utf-8") == f"{'b' * 32}\n"


def test_sandbox_distinguishes_watches_started_in_same_second(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    script = {"gh": {"auth token": [{"rc": 1}]}}
    write_status(
        status_root,
        state="done",
        exit_code=0,
        line="first result",
        watch_id="1" * 32,
    )
    first_rc, first_out, _ = run_wait_for(
        tmp_path, script, "pr", "7", "-R", "owner/repo", wait_for=copied
    )

    write_status(
        status_root,
        state="done",
        exit_code=0,
        line="second result",
        watch_id="2" * 32,
    )
    second_rc, second_out, _ = run_wait_for(
        tmp_path, script, "pr", "7", "-R", "owner/repo", wait_for=copied
    )

    assert first_rc == 0, first_out
    assert "first result" in first_out
    assert second_rc == 0, second_out
    assert "second result" in second_out


def test_sandbox_reads_each_status_generation_as_one_snapshot(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    status = write_status(
        status_root, state="done", exit_code=0, line="old success"
    )
    replacement = {
        "state": "done",
        "kind": "pr",
        "repo": "owner/repo",
        "number": 7,
        "watch_id": "b" * 32,
        "started_at": 1_700_000_001,
        "finished_at": 1_700_000_200,
        "exit": 1,
        "line": "new failure",
    }
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    jq_log = tmp_path / "jq-status-calls"
    jq_wrapper = bin_dir / "jq"
    jq_wrapper.write_text(
        """#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys

result = subprocess.run(
    [os.environ["REAL_JQ"], *sys.argv[1:]], capture_output=True, check=False
)
if Path(sys.argv[-1]) == Path(os.environ["STATUS_FILE"]):
    log = Path(os.environ["JQ_STATUS_LOG"])
    count = int(log.read_text() or "0") + 1 if log.exists() else 1
    log.write_text(str(count))
    if count == 2:
        target = Path(os.environ["STATUS_FILE"])
        temporary = target.with_suffix(".replacement")
        temporary.write_text(os.environ["REPLACEMENT"])
        os.replace(temporary, target)
sys.stdout.buffer.write(result.stdout)
sys.stderr.buffer.write(result.stderr)
raise SystemExit(result.returncode)
""",
        encoding="utf-8",
    )
    jq_wrapper.chmod(0o755)
    real_jq = shutil.which("jq")
    assert real_jq is not None
    rc, out, _ = run_wait_for(
        tmp_path,
        {"gh": {"auth token": [{"rc": 1}]}},
        "pr", "7", "-R", "owner/repo",
        wait_for=copied,
        extra_env={
            "REAL_JQ": real_jq,
            "STATUS_FILE": str(status),
            "JQ_STATUS_LOG": str(jq_log),
            "REPLACEMENT": json.dumps(replacement),
        },
    )

    assert jq_log.read_text(encoding="utf-8") == "1"
    assert rc == 0, out
    assert "old success" in out
    assert "new failure" not in out


def test_sandbox_concurrent_callers_keep_atomic_marker(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    write_status(status_root, state="done", exit_code=2, line="one result")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    gh = bin_dir / "gh"
    gh.write_text("#!/usr/bin/env bash\nexit 1\n", encoding="utf-8")
    gh.chmod(0o755)
    ready = tmp_path / "mv-ready"
    release = tmp_path / "mv-release"
    mv_wrapper = bin_dir / "mv"
    mv_wrapper.write_text(
        """#!/usr/bin/env python3
import os
from pathlib import Path
import time

ready = Path(os.environ["MV_READY"])
if not ready.exists():
    ready.touch()
    release = Path(os.environ["MV_RELEASE"])
    while not release.exists():
        time.sleep(0.01)
os.execv(os.environ["REAL_MV"], [os.environ["REAL_MV"], *os.sys.argv[1:]])
""",
        encoding="utf-8",
    )
    mv_wrapper.chmod(0o755)
    real_mv = shutil.which("mv")
    assert real_mv is not None
    home = tmp_path / "home"
    home.mkdir()
    env = {
        **os.environ,
        "HOME": str(home),
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "MV_READY": str(ready),
        "MV_RELEASE": str(release),
        "REAL_MV": real_mv,
    }
    argv = [
        "bash", str(copied), "pr", "7", "-R", "owner/repo", "--timeout", "30"
    ]
    first = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             text=True, env=env)
    second: subprocess.Popen[str] | None = None
    try:
        limit = time.monotonic() + 2
        while not ready.exists() and first.poll() is None and time.monotonic() < limit:
            time.sleep(0.01)
        assert ready.exists(), "first caller did not reach the atomic marker update"
        second = subprocess.Popen(
            argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=env
        )
        second_out, _ = second.communicate(timeout=5)
        release.touch()
        first_out, _ = first.communicate(timeout=5)
    finally:
        release.touch(exist_ok=True)
        if first.poll() is None:
            first.terminate()
            first.wait(timeout=5)
        if second is not None and second.poll() is None:
            second.terminate()
            second.wait(timeout=5)

    assert first.returncode == 2, first_out
    assert "one result" in first_out
    assert second.returncode == 2, second_out
    assert "one result" in second_out
    marker = home / ".cache/git-broker/watch-reported/owner/repo/pr-7"
    assert marker.read_text(encoding="utf-8") == f"{'a' * 32}\n"


def test_sandbox_stale_lock_directory_does_not_block_result(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    write_status(status_root, state="done", exit_code=0, line="still report")
    marker_dir = (
        tmp_path / "home" / ".cache" / "git-broker" / "watch-reported"
        / "owner" / "repo"
    )
    marker_dir.mkdir(parents=True)
    stale_lock = marker_dir / "pr-7.lock"
    stale_lock.mkdir()

    rc, out, _ = run_wait_for(
        tmp_path,
        {"gh": {"auth token": [{"rc": 1}]}},
        "pr", "7", "-R", "owner/repo",
        wait_for=copied,
    )

    assert rc == 0, out
    assert "still report" in out
    assert (marker_dir / "pr-7").read_text(encoding="utf-8") == f"{'a' * 32}\n"
    assert stale_lock.is_dir()


def test_sandbox_refuses_symlinked_report_marker(tmp_path: Path) -> None:
    status_root = tmp_path / "status"
    copied = sandbox_layout(tmp_path, status_root)
    write_status(status_root, state="done", exit_code=0, line="must not report")
    marker_dir = (
        tmp_path / "home" / ".cache" / "git-broker" / "watch-reported"
        / "owner" / "repo"
    )
    marker_dir.mkdir(parents=True)
    victim = tmp_path / "victim"
    victim.write_text("keep me\n", encoding="utf-8")
    (marker_dir / "pr-7").symlink_to(victim)

    rc, out, _ = run_wait_for(
        tmp_path,
        {"gh": {"auth token": [{"rc": 1}]}},
        "pr", "7", "-R", "owner/repo",
        wait_for=copied,
    )

    assert rc == 1, out
    assert "must not report" not in out
    assert victim.read_text(encoding="utf-8") == "keep me\n"


def sandboxed_job(tmp_path: Path, slug: str, script: str, **kwargs):
    return run_wait_for(tmp_path, {}, "job", slug, "--", "bash", "-c", script,
                        extra_env={"SANDBOX_RUNTIME": "1"}, **kwargs)


@pytest.fixture
def slug():
    name = f"sandboxed-job-{os.getpid()}-{time.monotonic_ns()}"
    yield name
    for suffix in ("log", "lock", "status"):
        Path(f"/tmp/{name}.{suffix}").unlink(missing_ok=True)


def test_sandboxed_job_runs_in_this_call_without_a_unit(tmp_path: Path, slug: str) -> None:
    rc, out, calls = sandboxed_job(tmp_path, slug, "echo ran; exit 0")
    assert rc == 0, out
    assert f"job {slug} ran inside the sandbox result=success" in out, out
    assert Path(f"/tmp/{slug}.log").read_text().splitlines() == ["ran", "MARKER_OK"]
    assert not any(c.startswith(("systemd-run", "systemctl")) for c in calls), calls


def test_sandboxed_job_failure_is_reported_with_its_status(tmp_path: Path, slug: str) -> None:
    rc, out, _ = sandboxed_job(tmp_path, slug, "echo bad; exit 7")
    assert rc == 1, out
    assert "status=7" in out, out
    assert Path(f"/tmp/{slug}.log").read_text().splitlines() == ["bad", "MARKER_FAILED rc=7"]


def test_sandboxed_job_that_exits_124_is_not_called_a_timeout(tmp_path: Path, slug: str) -> None:
    rc, out, _ = sandboxed_job(tmp_path, slug, "exit 124")
    assert rc == 1, out
    assert "status=124" in out and "timed out" not in out, out


def test_sandboxed_job_past_its_deadline_times_out(tmp_path: Path, slug: str) -> None:
    rc, out, _ = sandboxed_job(tmp_path, slug, "exec python3 -c \"import time; time.sleep(8)\"", timeout="3")
    assert rc == 124, out
    assert "timed out" in out, out


def test_sandboxed_job_ignoring_sigterm_is_killed_soon_after_its_deadline(
    tmp_path: Path, slug: str
) -> None:
    pid_file = tmp_path / "pid"
    child = ("import os, signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); "
             f"open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(40)")
    started = time.monotonic()
    rc, out, _ = sandboxed_job(tmp_path, slug, f"exec python3 -c {json.dumps(child)}",
                               timeout="5")
    elapsed = time.monotonic() - started
    assert rc == 124 and "timed out" in out, out
    assert elapsed < 20, elapsed
    with pytest.raises(ProcessLookupError):
        os.kill(int(pid_file.read_text()), 0)


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGINT, signal.SIGHUP])
def test_stopping_a_sandboxed_wait_stops_its_job_before_freeing_the_slug(
    tmp_path: Path, slug: str, sig: signal.Signals
) -> None:
    pid_file = tmp_path / "pid"
    child = f"import os, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(60)"
    proc = subprocess.Popen(["bash", str(WAIT_FOR), "job", slug, "--timeout", "120", "--",
                             "python3", "-c", child],
                            env={**os.environ, "SANDBOX_RUNTIME": "1"},
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    started = time.monotonic()
    while not (pid_file.exists() and pid_file.read_text()):
        assert proc.poll() is None and time.monotonic() - started < 20
        time.sleep(0.05)
    job = int(pid_file.read_text())
    try:
        proc.send_signal(sig)
        assert proc.wait(timeout=20) != 0
        with pytest.raises(ProcessLookupError):
            os.kill(job, 0)
        assert subprocess.run(["flock", "-n", f"/tmp/{slug}.lock", "true"]).returncode == 0
    finally:
        with contextlib.suppress(ProcessLookupError):
            os.kill(job, signal.SIGKILL)


def test_a_stop_landing_before_the_job_pid_is_known_still_stops_the_job(
    tmp_path: Path, slug: str
) -> None:
    gate = tmp_path / "forked"
    source = WAIT_FOR.read_text()
    anchor = "  child=$!\n"
    assert source.count(anchor) == 1
    staged = tmp_path / "wait-for"
    staged.write_text(source.replace(anchor, f"  : >{gate}; sleep 2\n{anchor}"))
    pid_file = tmp_path / "pid"
    child = f"import os, time; open({str(pid_file)!r}, 'w').write(str(os.getpid())); time.sleep(60)"
    proc = subprocess.Popen(["bash", str(staged), "job", slug, "--timeout", "120", "--",
                             "python3", "-c", child],
                            env={**os.environ, "SANDBOX_RUNTIME": "1"},
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    started = time.monotonic()
    while not gate.exists():
        assert proc.poll() is None and time.monotonic() - started < 20
        time.sleep(0.01)
    proc.send_signal(signal.SIGTERM)
    assert proc.wait(timeout=20) == 128 + signal.SIGTERM
    while not (pid_file.exists() and pid_file.read_text()) and time.monotonic() - started < 10:
        time.sleep(0.05)
    if pid_file.exists() and pid_file.read_text():
        job = int(pid_file.read_text())
        try:
            with pytest.raises(ProcessLookupError):
                os.kill(job, 0)
        finally:
            with contextlib.suppress(ProcessLookupError):
                os.kill(job, signal.SIGKILL)


@pytest.mark.parametrize("suffix", ["lock", "log"])
def test_a_fifo_at_a_sandboxed_jobs_lock_or_log_does_not_outlast_the_deadline(
    tmp_path: Path, slug: str, suffix: str
) -> None:
    planted = Path(f"/tmp/{slug}.{suffix}")
    os.mkfifo(planted)
    ran = tmp_path / "ran"
    started = time.monotonic()
    proc = subprocess.run(["bash", str(WAIT_FOR), "job", slug, "--timeout", "3", "--",
                           "touch", str(ran)],
                          env={**os.environ, "SANDBOX_RUNTIME": "1"},
                          stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          timeout=20, check=False)
    assert time.monotonic() - started < 10
    assert proc.returncode == 3, proc.stdout + proc.stderr
    assert not ran.exists()


def test_repeating_a_sandboxed_wait_adopts_the_finished_run(tmp_path: Path, slug: str) -> None:
    counter = tmp_path / "count"
    script = f"echo x >>{counter}"
    assert sandboxed_job(tmp_path, slug, script)[0] == 0
    rc, out, _ = sandboxed_job(tmp_path, slug, script)
    assert rc == 0, out
    assert "already ran" in out, out
    assert counter.read_text() == "x\n"

    Path(f"/tmp/{slug}.status").write_text("MARKER_FAILED rc=7\n")
    rc, out, _ = sandboxed_job(tmp_path, slug, script)
    assert rc == 1 and "status=7" in out, out
    assert counter.read_text() == "x\n"


def test_a_timed_out_job_whose_output_ends_in_the_marker_is_run_again(
    tmp_path: Path, slug: str
) -> None:
    # The job's own last line was MARKER_OK when the deadline killed it; read
    # from the log, the retry adopted that as success (reproduced at 84c00e9).
    counter = tmp_path / "count"
    rc, out, _ = sandboxed_job(
        tmp_path, slug,
        f"echo x >>{counter}; echo MARKER_OK; exec python3 -c \"import time; time.sleep(30)\"",
        timeout="3")
    assert rc == 124, out
    rc, out, _ = sandboxed_job(tmp_path, slug, f"echo x >>{counter}")
    assert rc == 0 and "already ran" not in out, out
    assert counter.read_text() == "x\nx\n"


def test_a_log_ending_in_the_marker_without_a_status_is_not_adopted(
    tmp_path: Path, slug: str
) -> None:
    counter = tmp_path / "count"
    Path(f"/tmp/{slug}.log").write_text("MARKER_OK\n")
    rc, out, _ = sandboxed_job(tmp_path, slug, f"echo x >>{counter}")
    assert rc == 0 and "already ran" not in out, out
    assert counter.read_text() == "x\n"


def test_sandboxed_job_output_without_a_final_newline_is_still_adopted(
    tmp_path: Path, slug: str
) -> None:
    counter = tmp_path / "count"
    script = f"echo x >>{counter}; printf 'unterminated\\0'"
    assert sandboxed_job(tmp_path, slug, script)[0] == 0
    rc, out, _ = sandboxed_job(tmp_path, slug, script)
    assert rc == 0 and "already ran" in out, out
    assert counter.read_text() == "x\n"


def test_target_that_looks_like_an_option_is_refused(tmp_path: Path) -> None:
    rc, _, calls = run_wait_for(tmp_path, {}, "unit", "--host=example.invalid", "--user")
    assert rc == 64
    assert calls == []


@pytest.mark.parametrize("args", [("unit", "x", "--bogus"), ("unit", "a/b"),
                                  ("unit", "x", "--timeout", "soon")])
def test_unit_usage_runs_no_caller_path_binary(tmp_path: Path, args: tuple[str, ...]) -> None:
    marker = tmp_path / "sed-ran"
    fake = tmp_path / "fake-bin"
    fake.mkdir()
    (fake / "sed").write_text(f"#!/bin/sh\n: >{marker}\ncat >/dev/null\n")
    (fake / "sed").chmod(0o755)
    proc = subprocess.run([shutil.which("bash"), "-p", str(WAIT_FOR), *args],
                          capture_output=True, text=True, timeout=30,
                          env={**os.environ, "PATH": f"{fake}:{os.environ['PATH']}"},
                          check=False)
    assert proc.returncode == 64
    assert not marker.exists()


@pytest.mark.parametrize("value, expected", [("08", 1), ("86400", 1), ("0086400", 1),
                                             ("86401", 64), ("18446744073709551615", 64)])
def test_unit_timeout_that_bash_cannot_add_is_not_an_instant_timeout(
    tmp_path: Path, value: str, expected: int
) -> None:
    running = {**SUCCEEDED_UNIT, "SubState": "running"}
    rc, out, calls = run_wait_for(tmp_path, {"systemctl": [running, running, FAILED_UNIT]},
                                  "unit", "gate", "--user", timeout=value)
    assert rc == expected, out
    assert not re.search(r"line \d+:", out), out
    if expected == 64:
        assert calls == []


# --review-by: CI already green on the head does not mean the reviewer the
# caller asked for has reviewed it. 2026-12-03 (ARTL on the CodeRabbit loop):
# `@coderabbitai review` on a paused PR with green checks, then `wait-for pr`,
# returned at once, before CodeRabbit's review of the head landed.
def _pr(reviews: list[dict]) -> dict:
    return {"stdout": {"state": "OPEN", "mergeable": "MERGEABLE", "mergeStateStatus": "CLEAN",
                       "headRefOid": "head2", "reviews": reviews}}


CR_OLD = {"author": {"login": "coderabbitai"}, "state": "CHANGES_REQUESTED", "commit": {"oid": "head1"}}
CR_NEW = {"author": {"login": "coderabbitai"}, "state": "COMMENTED", "commit": {"oid": "head2"},
          "body": "No actionable comments were generated in the recent review."}
GREEN = {"stdout": [{"bucket": "pass"}]}


def test_pr_review_by_waits_for_that_reviewers_review_of_the_head(tmp_path: Path) -> None:
    script = {"gh": {"pr view": [_pr([CR_OLD])] * 7 + [_pr([CR_OLD, CR_NEW])],
                     "pr checks": [GREEN]}}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0, out
    assert "review-by=coderabbitai:reviewed" in out, out
    assert sum("pr view" in c for c in calls) >= 8, calls


def test_pr_review_by_an_older_heads_review_never_counts(tmp_path: Path) -> None:
    script = {"gh": {"pr view": [_pr([CR_OLD])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r",
                              "--review-by", "coderabbitai", timeout="3")
    assert rc == 124, out


def test_pr_review_by_ignores_other_reviewers(tmp_path: Path) -> None:
    human = {**CR_NEW, "author": {"login": "someone"}}
    script = {"gh": {"pr view": [_pr([human])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r",
                              "--review-by", "coderabbitai", timeout="3")
    assert rc == 124, out


def test_pr_review_by_matches_a_bot_login_with_its_suffix(tmp_path: Path) -> None:
    bot = {**CR_NEW, "author": {"login": "coderabbitai[bot]"}}
    script = {"gh": {"pr view": [_pr([bot])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out


def test_review_by_is_only_for_pr(tmp_path: Path) -> None:
    rc, out, _ = run_wait_for(tmp_path, {}, "run", "5", "--review-by", "x")
    assert rc == 64, out


def test_review_by_without_gh_auth_is_unknown_not_ignored(tmp_path: Path) -> None:
    # The sandbox host watch only knows CI: silently dropping --review-by
    # there would report a PR settled before the review it was asked to wait on.
    script = {"gh": {"auth token": [{"rc": 1}], "pr view": [_pr([CR_NEW])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 3 and "--review-by" in out, out


def test_pr_review_by_a_reply_only_review_is_no_review(tmp_path: Path) -> None:
    # claude-config #122, review 6141107296: CodeRabbit's reply inside a thread
    # is a COMMENTED review with an empty body on the then head. It is not a
    # review of that head and must not end the wait.
    reply = {**CR_NEW, "body": ""}
    script = {"gh": {"pr view": [_pr([CR_OLD, reply])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r",
                              "--review-by", "coderabbitai", timeout="3")
    assert rc == 124, out


def test_pr_review_by_an_approval_without_a_body_counts(tmp_path: Path) -> None:
    approve = {**CR_NEW, "state": "APPROVED", "body": ""}
    script = {"gh": {"pr view": [_pr([approve])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out


def test_pr_review_by_accepts_the_login_with_its_bot_suffix(tmp_path: Path) -> None:
    script = {"gh": {"pr view": [_pr([CR_NEW])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r",
                              "--review-by", "coderabbitai[bot]", timeout="3")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out


def test_pr_review_by_resettles_when_the_head_moves_during_the_review_wait(tmp_path: Path) -> None:
    # CodeRabbit on claude-config #128 (round 1): a push during the review wait
    # let a review of the new head end the wait while the checks that settled
    # were the old head's, and the new head's still pending ones counted as no
    # failure. The new head's checks must settle again before the verdict.
    def at(head: str, reviews: list[dict]) -> dict:
        return {"stdout": {**_pr(reviews)["stdout"], "headRefOid": head}}
    pending = {"stdout": [{"bucket": "pending"}]}
    script = {"gh": {"pr view": [at("head1", [])] * 3 + [at("head2", [CR_NEW])],
                     "pr checks": [GREEN, GREEN, pending, GREEN, GREEN]}}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out
    assert sum("pr checks" in c and "--watch" in c for c in calls) == 2, calls


def test_pr_review_by_resettles_when_the_head_moves_after_the_review_matched(tmp_path: Path) -> None:
    # CodeRabbit on claude-config #128 (round 4 architecture note): once a
    # review matched, the final mergeState and check reads did not check the
    # SHA again, so a push in between joined one head's review with another
    # head's still pending checks. The final reads are now bracketed by the head.
    def at(head: str, reviews: list[dict]) -> dict:
        return {"stdout": {**_pr(reviews)["stdout"], "headRefOid": head}}
    old = {**CR_NEW, "commit": {"oid": "head1"}}
    pending = {"stdout": [{"bucket": "pending"}]}
    script = {"gh": {"pr view": [at("head1", [old])] * 6 + [at("head2", [old, CR_NEW])],
                     "pr checks": [GREEN, GREEN, GREEN, pending, GREEN, GREEN]}}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out
    assert sum("pr checks" in c and "--watch" in c for c in calls) == 2, calls



def test_pr_review_by_resettles_when_checks_go_pending_again_on_the_same_head(tmp_path: Path) -> None:
    # CodeRabbit on claude-config #128 (round 8 architecture note): during the
    # review wait a check can be re-run on the same SHA. The final read counted
    # only failed and cancelled checks, so a pending one passed as settled.
    pending = {"stdout": [{"bucket": "pending"}]}
    script = {"gh": {"pr view": [_pr([CR_NEW])],
                     "pr checks": [GREEN, GREEN, pending, GREEN, GREEN, GREEN]}}
    rc, out, calls = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out
    assert sum("pr checks" in c and "--watch" in c for c in calls) == 2, calls


def test_pr_review_by_reads_actions_runs_again_after_the_review_wait(tmp_path: Path) -> None:
    # CodeRabbit on claude-config #128 (round 10 note): with checks unreadable,
    # the Actions fallback was read before the review wait only, so a re-run
    # that failed during the wait still exited 0.
    unreadable = {"rc": 1, "stderr": "GraphQL: Resource not accessible by personal access token"}
    green = {"stdout": [{"status": "completed", "conclusion": "success", "name": "CI"}]}
    failed = {"stdout": [{"status": "completed", "conclusion": "failure", "name": "CI"}]}
    script = {"gh": {"pr view": [_pr([CR_NEW])], "pr checks": [unreadable],
                     "run list": [green, failed]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 1 and "failed=1" in out, out


# claude-config #131 (2026-12-04): with no findings CodeRabbit posts no review
# object, only its summary comment naming the commit it reviewed. Every
# --review-by slice timed out on a head CodeRabbit had finished with.
def _summary(sha: str, text: str = "No actionable comments were generated in the recent review.") -> dict:
    cover = json.dumps({"sourceCommitId": sha, "coveredCommitId": sha, "kind": "reviewed"})
    return {"author": {"login": "coderabbitai"},
            "body": f"<!-- final_review_risk_coverage:{cover} -->\n\n{text}"}


def _pr_with(reviews: list[dict], comments: list[dict]) -> dict:
    return {"stdout": {**_pr(reviews)["stdout"], "comments": comments}}


def test_pr_review_by_a_clean_review_without_a_review_object_counts(tmp_path: Path) -> None:
    script = {"gh": {"pr view": [_pr_with([CR_OLD], [_summary("head2")])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out


def test_pr_review_by_a_clean_summary_in_other_words_counts(tmp_path: Path) -> None:
    # claude-config #151: "Automatic approval withheld", no "No actionable comments".
    note = _summary("head2", "**Automatic approval withheld**\n2 CodeRabbit review threads are still open and must be resolved first.")
    script = {"gh": {"pr view": [_pr_with([CR_OLD], [note])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out


def test_pr_review_by_a_summary_with_findings_counts(tmp_path: Path) -> None:
    # The marker decides; the summary's prose is never read.
    note = _summary("head2", "**Actionable comments posted: 1**")
    script = {"gh": {"pr view": [_pr_with([CR_OLD], [note])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 0 and "review-by=coderabbitai:reviewed" in out, out


def test_pr_review_by_a_summary_of_an_older_head_or_by_another_author_never_counts(tmp_path: Path) -> None:
    skipped = json.dumps({"sourceCommitId": "head2", "coveredCommitId": "head2", "kind": "skipped"})
    for note in (_summary("head1"), {**_summary("head2"), "author": {"login": "someone"}},
                 {"author": {"login": "coderabbitai"},
                  "body": f"<!-- final_review_risk_coverage:{skipped} -->\n\nReview skipped."}):
        script = {"gh": {"pr view": [_pr_with([CR_OLD], [note])], "pr checks": [GREEN]}}
        rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r",
                                  "--review-by", "coderabbitai", timeout="3")
        assert rc == 124, (note, out)


# Fresh close-out 26010bd-0515: the reader is the authority on "reviewed".
def test_pr_review_by_a_comment_only_review_body_is_no_review(tmp_path: Path) -> None:
    hidden = {**CR_NEW, "body": "<!-- internal state -->\n"}
    script = {"gh": {"pr view": [_pr([CR_OLD, hidden])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai", timeout="3")
    assert rc == 124, out


def test_pr_review_by_waits_while_a_review_is_in_progress(tmp_path: Path) -> None:
    busy = {"author": {"login": "coderabbitai"},
            "body": "<!-- This is an auto-generated comment: review in progress by coderabbit.ai -->"}
    script = {"gh": {"pr view": [_pr_with([CR_NEW], [busy])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai", timeout="3")
    assert rc == 124, out


def test_pr_review_by_an_unsubmitted_review_never_counts(tmp_path: Path) -> None:
    # CodeRabbit on #132: a PENDING review is a draft its author has not
    # submitted, visible to that author (--review-by <own login>).
    draft = {**CR_NEW, "state": "PENDING", "body": "draft"}
    script = {"gh": {"pr view": [_pr([draft])], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r",
                              "--review-by", "coderabbitai", timeout="3")
    assert rc == 124, out


def test_pr_review_by_a_conflict_during_the_review_wait_is_reported(tmp_path: Path) -> None:
    # CodeRabbit on #132: a base update during the review wait left the head
    # alone but made the PR conflict; the verdict used the mergeable read
    # from before the wait.
    conflict = {"stdout": {**_pr([CR_NEW])["stdout"], "mergeable": "CONFLICTING",
                           "mergeStateStatus": "DIRTY"}}
    script = {"gh": {"pr view": [_pr([])] * 7 + [conflict], "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 2 and "mergeable=CONFLICTING" in out, out


def test_pr_review_by_a_failed_mergeable_reread_is_read_again(tmp_path: Path) -> None:
    # CodeRabbit on #132, round 2: the mergeable read after the review wait
    # failed (empty); the verdict took that as settled instead of reading again.
    conflict = {"stdout": {**_pr([CR_NEW])["stdout"], "mergeable": "CONFLICTING",
                           "mergeStateStatus": "DIRTY"}}
    script = {"gh": {"pr view": [_pr([])] * 7 + [_pr([CR_NEW]), {"rc": 1}, conflict],
                     "pr checks": [GREEN]}}
    rc, out, _ = run_wait_for(tmp_path, script, "pr", "7", "-R", "o/r", "--review-by", "coderabbitai")
    assert rc == 2 and "mergeable=CONFLICTING" in out, out
