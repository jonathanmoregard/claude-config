"""The handoff wait must be bounded by the session going idle, not by a clock.

Regression: a flat 240s deadline fired against a session that was mid-turn and
gave up 111 seconds before its (correct) handoff landed. An injected instruction
cannot be read until the current turn ends, so patience has to track whether the
session is still working.
"""
import importlib.util
import json
import os
import sys
from pathlib import Path

import pytest

# `runtime/` once the layout migration has landed, the repository root before
# it. Only the projected subset moves; tests/ stays at the root.
RUNTIME = Path(__file__).resolve().parents[1]
if (RUNTIME / "runtime").is_dir():
    RUNTIME = RUNTIME / "runtime"

SPEC = importlib.util.spec_from_file_location(
    "inplace_reset", RUNTIME / "inplace_reset.py")
ir = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ir)

SID = "11111111-2222-3333-4444-555555555555"


@pytest.fixture
def registry(tmp_path, monkeypatch):
    """A fake ~/.claude/sessions/<pid>.json we can flip between busy and idle."""
    home = tmp_path / "home"
    (home / ".claude" / "sessions").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))

    def write(status, sid=SID, pid=os.getpid()):
        (home / ".claude" / "sessions" / f"{pid}.json").write_text(
            json.dumps({"pid": pid, "sessionId": sid, "status": status}))

    return write


def test_busy_session_reads_as_working(registry):
    registry("busy")
    assert ir.session_is_working(os.getpid(), SID) is True


def test_idle_session_does_not_read_as_working(registry):
    registry("idle")
    assert ir.session_is_working(os.getpid(), SID) is False


def test_registry_for_a_different_session_is_ignored(registry):
    # Same pid reused by a session that is not ours: its busyness is not ours.
    registry("busy", sid="99999999-0000-0000-0000-000000000000")
    assert ir.session_is_working(os.getpid(), SID) is False


def test_missing_registry_degrades_to_not_working(tmp_path, monkeypatch):
    # Degrading to False means the plain idle timeout applies, which is the
    # behaviour this replaced — never an infinite wait.
    home = tmp_path / "home"
    (home / ".claude" / "sessions").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    assert ir.session_is_working(os.getpid(), SID) is False


def test_dead_process_does_not_read_as_working(registry):
    registry("busy", pid=2 ** 22 - 1)
    assert ir.session_is_working(2 ** 22 - 1, SID) is False


# --- Leaving the turn before the clear ---------------------------------------
#
# Regression, sid f90449b2 on 2026-08-27: the handoff wait breaks the moment the
# file exists, which is the session's Write TOOL CALL, not the end of its turn.
# `/clear` went out 11 seconds before `end_turn` and the TUI queued it as text —
# `queue-operation enqueue` carrying the write-instruction with `/clear` on the
# end, then `remove`. The command never ran and the handoff turn was spent for
# nothing.

def test_a_session_still_in_its_turn_does_not_get_cleared(registry):
    registry("busy")
    assert ir.wait_for_turn_to_end(os.getpid(), SID, deadline_seconds=0) is False


def test_the_clear_proceeds_once_the_turn_has_ended(registry):
    registry("idle")
    assert ir.wait_for_turn_to_end(os.getpid(), SID, deadline_seconds=0) is True


def test_a_turn_that_ends_while_we_wait_is_waited_out(registry, monkeypatch):
    # The whole point: busy now, idle a moment later, and the clear still lands.
    registry("busy")
    calls = {"n": 0}
    real = ir.session_is_working

    def flips(spid, sid):
        calls["n"] += 1
        if calls["n"] >= 3:
            registry("idle")
        return real(spid, sid)

    monkeypatch.setattr(ir, "session_is_working", flips)
    monkeypatch.setattr(ir.time, "sleep", lambda _s: None)
    assert ir.wait_for_turn_to_end(os.getpid(), SID) is True
    assert calls["n"] >= 3


def test_an_unreadable_registry_does_not_block_the_clear(tmp_path, monkeypatch):
    # Degrading to "not working" restores the pre-fix behaviour — send now — and
    # the post-clear confirmation still refuses if the clear did not land. The
    # alternative, refusing whenever the registry is unreadable, would hand a
    # missing file a veto over every reset.
    home = tmp_path / "home"
    (home / ".claude" / "sessions").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    assert ir.wait_for_turn_to_end(os.getpid(), SID, deadline_seconds=0) is True


def test_the_turn_wait_is_bounded_and_settles_before_sending():
    # Bounded: the instruction it answers says "write the file and then stop", so
    # a tail longer than this is not that turn's tail.
    assert 0 < ir.CLEAR_IDLE_WAIT_SECONDS <= 300
    # ...and it must clear the measured 11s gap between the Write tool call and
    # `end_turn` with room to spare.
    assert ir.CLEAR_IDLE_WAIT_SECONDS >= 60
    assert ir.TURN_SETTLE_SECONDS > 0


def test_grace_is_longer_than_a_turn_and_cap_bounds_the_wait():
    assert ir.WRITE_IDLE_GRACE_SECONDS >= 240
    assert ir.WRITE_WAIT_CAP_SECONDS > ir.WRITE_IDLE_GRACE_SECONDS
    # The cap has to clear a long single tool call: a deep research call runs
    # 10-15 minutes and the session cannot read the instruction until it ends.
    assert ir.WRITE_WAIT_CAP_SECONDS >= 900


# --- Draining background subagents before the clear --------------------------
#
# A clear ends the context, not the work. Subagents this session dispatched keep
# running and the clear interrupts every one of them, so the reset waits them out
# first. Liveness is read from each transcript's LAST ENTRY, never from mtime:
# a transcript sits unchanged for the whole of one long tool call.

@pytest.fixture
def subagents(tmp_path, monkeypatch):
    """Write fake subagent transcripts for SID and return their directory."""
    home = tmp_path / "home"
    d = home / ".claude" / "projects" / "-some-project" / SID / "subagents"
    d.mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))

    def write(agent_id, entry, age=0.0):
        p = d / f"agent-{agent_id}.jsonl"
        p.write_text(json.dumps(entry) + "\n" if not isinstance(entry, str) else entry)
        if age:
            import time
            os.utime(p, (time.time() - age, time.time() - age))
        return p

    return write


def _assistant(stop_reason, blocks):
    return {"message": {"role": "assistant", "stop_reason": stop_reason, "content": blocks}}


def test_a_finished_agent_does_not_hold_the_reset(subagents):
    subagents("done", _assistant("end_turn", [{"type": "text", "text": "result"}]))
    assert ir.live_subagents(SID) == []


def test_an_agent_waiting_on_a_tool_is_live(subagents):
    subagents("midtool", _assistant("tool_use", [{"type": "tool_use", "name": "Read"}]))
    assert ir.live_subagents(SID) == ["midtool"]


def test_an_already_interrupted_agent_does_not_hold_the_reset(subagents):
    # A casualty of some EARLIER clear must not pin this one for three hours.
    subagents("killed", {"message": {"role": "user", "content": [
        {"type": "text", "text": ir.INTERRUPTED_MARK}]}})
    assert ir.live_subagents(SID) == []


def test_a_stale_transcript_is_treated_as_a_dead_agent(subagents):
    subagents("corpse", _assistant("tool_use", [{"type": "tool_use", "name": "Read"}]),
              age=ir.SUBAGENT_STALE_SECONDS + 60)
    assert ir.live_subagents(SID) == []


def test_an_unparseable_transcript_cannot_veto_every_future_reset(subagents):
    subagents("corrupt", "{ this is not json\n")
    assert ir.live_subagents(SID) == []


def test_only_this_session_s_agents_are_waited_on(tmp_path, monkeypatch):
    home = tmp_path / "home"
    other = home / ".claude" / "projects" / "-some-project" / "other-sid" / "subagents"
    other.mkdir(parents=True)
    (other / "agent-notours.jsonl").write_text(
        json.dumps(_assistant("tool_use", [{"type": "tool_use", "name": "Read"}])) + "\n")
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    assert ir.live_subagents(SID) == []


def test_a_missing_projects_tree_degrades_to_nothing_running(tmp_path, monkeypatch):
    # Degrading to "nothing live" keeps the previous behaviour (clear proceeds)
    # rather than making an unreadable directory block every reset forever.
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / "home"))
    assert ir.live_subagents(SID) == []


def test_the_drain_ceiling_is_three_hours_and_exceeds_staleness():
    # Set by the operator 2026-08-20. A review or fix agent legitimately runs
    # over an hour; cutting one short costs the work, waiting costs only time.
    assert ir.SUBAGENT_WAIT_CAP_SECONDS == 3 * 60 * 60
    # A dead agent must be skippable well inside the ceiling, or it holds the
    # drain open for the full three hours.
    assert ir.SUBAGENT_STALE_SECONDS < ir.SUBAGENT_WAIT_CAP_SECONDS
    # ...but must still clear the longest observed silent gap in a live agent.
    assert ir.SUBAGENT_STALE_SECONDS >= 900


# --- Draining background wait-for waiters before the clear --------------------
#
# A `wait-for` the session started in the background reports back into the
# session's context. Clearing while it runs loses that result, so the reset
# waits these out too. Real processes, so the process-tree reading is exercised.

@pytest.fixture
def session(tmp_path):
    """Start fake sessions whose children run a stand-in `wait-for`."""
    import subprocess
    import time
    waitfor = tmp_path / "wait-for"
    waitfor.write_text("#!/bin/sh\nsleep 30\n")
    waitfor.chmod(0o755)
    procs = []

    def start(*waits, nested=False):
        # nested: the shape Claude Code's Bash tool runs, a shell evaluating
        # the command in the foreground.
        calls = [f"bash -p {waitfor} {w}" for w in waits]
        jobs = " ".join(f"sh -c '{c}; true' &" if nested else f"{c} &" for c in calls)
        p = subprocess.Popen(["bash", "-c", f"{jobs} wait"])
        procs.append(p)
        deadline = time.time() + 5
        while time.time() < deadline and len(ir.live_waiters(p.pid)) < sum(
                not w.startswith("agent") for w in waits):
            time.sleep(0.05)
        return p

    yield start
    for p in procs:
        subprocess.run(["pkill", "-P", str(p.pid)], check=False)
        p.kill()
        p.wait()


def test_a_running_waiter_holds_the_reset(session):
    p = session("pr 406")
    assert ir.live_waiters(p.pid) == ["pr 406"]


def test_a_waiter_under_a_nested_shell_holds_the_reset(session):
    p = session("job lane-1 -- true", nested=True)
    assert ir.live_waiters(p.pid) == ["job lane-1"]


def test_an_agent_waiter_does_not_hold_the_reset(session):
    # The subagent drain already waits on the agent it watches.
    p = session("agent a31d1d5af265cdfb9")
    assert ir.live_waiters(p.pid) == []


def test_another_session_s_waiter_is_not_waited_on(session):
    session("pr 1")
    mine = session()
    assert ir.live_waiters(mine.pid) == []


def test_a_nested_claude_session_s_waiter_is_not_waited_on(tmp_path):
    # `claude -p` run from Bash, or any nested Claude process, is a different
    # session; its waiters report there, not here.
    import subprocess
    import time
    waitfor = tmp_path / "wait-for"
    waitfor.write_text("#!/bin/sh\nsleep 30\n")
    waitfor.chmod(0o755)
    nested = tmp_path / "nested.sh"
    nested.write_text(f"bash -p {waitfor} pr 1 &\nwait\n")
    p = subprocess.Popen(["bash", "-c", f"(exec -a claude bash {nested}) & wait"])
    try:
        deadline = time.time() + 5
        while time.time() < deadline and not any(
                str(waitfor) in argv for _, argv in ir._process_table().values()):
            time.sleep(0.05)
        assert any(str(waitfor) in argv for _, argv in ir._process_table().values())
        assert ir.live_waiters(p.pid) == []
    finally:
        subprocess.run(["pkill", "-f", str(waitfor)], check=False)
        p.kill()
        p.wait()


@pytest.fixture
def ended_waiter(tmp_path):
    """A live session whose `wait-for pr 406` child has exited, reaped or not."""
    import signal
    import subprocess
    import time
    waitfor = tmp_path / "wait-for"
    waitfor.write_text("#!/bin/sh\nwhile :; do sleep 0.1; done\n")
    waitfor.chmod(0o755)
    procs = []

    def start(reaped):
        # `exec sleep` leaves no shell behind to reap the waiter: it stays a zombie.
        tail = "while :; do sleep 0.1; done" if reaped else "exec sleep 30"
        p = subprocess.Popen(["bash", "-c", f"bash -p {waitfor} pr 406 & {tail}"])
        procs.append(p)
        deadline = time.time() + 5
        while time.time() < deadline and ir.live_waiters(p.pid) != ["pr 406"]:
            time.sleep(0.05)
        assert ir.live_waiters(p.pid) == ["pr 406"]
        wpid = next(pid for pid, (ppid, argv) in ir._process_table().items()
                    if ppid == p.pid and str(waitfor) in argv)
        os.kill(wpid, signal.SIGKILL)
        while time.time() < deadline:
            try:
                state = Path(f"/proc/{wpid}/stat").read_text().rsplit(")", 1)[1].split()[0]
            except OSError:
                state = "gone"
            if state == ("gone" if reaped else "Z"):
                break
            time.sleep(0.05)
        assert state == ("gone" if reaped else "Z")
        assert p.poll() is None
        return p

    yield start
    for p in procs:
        p.kill()
        p.wait()


def test_a_finished_waiter_no_longer_holds_the_reset(ended_waiter):
    p = ended_waiter(reaped=True)
    assert ir.live_waiters(p.pid) == []


def test_an_exited_unreaped_waiter_no_longer_holds_the_reset(ended_waiter):
    p = ended_waiter(reaped=False)
    assert ir.live_waiters(p.pid) == []


@pytest.mark.parametrize("command, counts", [
    ("~/.claude/scripts/wait-for pr 125 --merged", True),
    ("mkdir -p /tmp/x && (/home/u/.claude/scripts/wait-for unit nixos-deploy.service"
     " --since now; echo done)", True),
    ("~/.claude/scripts/wait-for agent a31d1d5af265cdfb9", False),
    ("pgrep -af 'wait-for'; grep -n 'wait-for pr' notes.md", False),
    ("sh -c '~/.claude/scripts/wait-for pr 406 --merged'", True),
    ("bash -lc 'cd /tmp && wait-for run 77'", True),
    ("cat > h.md <<'EOF'\n# Mission\nsh -c 'wait-for pr 406 --merged'\nEOF", False),
    ("grep -c 'wait-for pr' notes.md", False),
])
def test_launched_work_reads_waiter_calls_from_the_transcript(
        tmp_path, monkeypatch, command, counts):
    home = tmp_path / "home"
    project = home / ".claude" / "projects" / "-some-project"
    project.mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    (project / f"{SID}.jsonl").write_text(json.dumps({"message": {"content": [
        {"type": "tool_use", "id": "toolu_1", "name": "Bash",
         "input": {"command": command, "run_in_background": True}}]}}) + "\n")
    assert ir.launched_work(SID) == ({"toolu_1"} if counts else set())
