"""Every terminal path of an in-place reset ATTEMPT leaves a machine-readable
outcome — and the two paths that are not an attempt leave none.

Regression, sid 6f11dbf0 on 2026-09-04: the reset aborted ("still mid-turn 120s
after the handoff landed"), the trigger's state stayed armed:false, and the
session never retried — the only record of the abort was a prose line in
inplace-reset.log, which the trigger rightly does not parse. outcome.json in the
session dir is the machine channel; the log stays human-forensic.

The record is best-effort, like log(): an unwritable outcome file must never
turn a completed reset into a failure, nor block an abort path that destroyed
nothing.
"""
import fcntl
import importlib.util
import json
import os
import time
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
def sessions(tmp_path, monkeypatch):
    d = tmp_path / "sessions"
    d.mkdir()
    monkeypatch.setenv("CLAUDE_SESSIONS_DIR", str(d))
    return d


@pytest.fixture
def registry(tmp_path, monkeypatch):
    """A fake ~/.claude/sessions/<pid>.json — same harness as
    test_inplace_reset_wait.py."""
    home = tmp_path / "home"
    (home / ".claude" / "sessions").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))

    def write(status, sid=SID, pid=os.getpid()):
        (home / ".claude" / "sessions" / f"{pid}.json").write_text(
            json.dumps({"pid": pid, "sessionId": sid, "status": status}))

    return write


def read_outcome(sessions):
    return json.loads((sessions / SID / "outcome.json").read_text())


# --- The helper itself --------------------------------------------------------

def test_write_outcome_shape(sessions):
    ir.write_outcome(SID, "aborted", "mid_turn_timeout")
    o = read_outcome(sessions)
    assert o["status"] == "aborted"
    assert o["reason"] == "mid_turn_timeout"
    assert isinstance(o["at"], int)
    assert abs(o["at"] - time.time()) < 5


def test_a_second_outcome_replaces_the_first(sessions):
    ir.write_outcome(SID, "aborted", "mid_turn_timeout")
    ir.write_outcome(SID, "ok", "reset_complete")
    assert read_outcome(sessions)["status"] == "ok"


def test_unwritable_outcome_never_raises(tmp_path, monkeypatch):
    # Point the sessions root at a FILE so every mkdir/write under it fails.
    blocked = tmp_path / "blocked"
    blocked.write_text("not a directory")
    monkeypatch.setenv("CLAUDE_SESSIONS_DIR", str(blocked))
    ir.write_outcome(SID, "ok", "reset_complete")  # must swallow, not raise


# --- Terminal paths through main() --------------------------------------------

def test_abort_before_lock_records_an_outcome(sessions, monkeypatch):
    monkeypatch.setattr(ir, "session_pid", lambda start=None: None)
    assert ir.main(["--sid", SID]) == 1
    o = read_outcome(sessions)
    assert o["status"] == "aborted"
    assert o["reason"] == "no_session_pid"


def test_invalid_sid_writes_no_outcome_anywhere(sessions):
    # The sid IS the path component the record would be filed under; an invalid
    # one has no valid session dir to write into.
    assert ir.main(["--sid", "../escape"]) == 1
    assert list(sessions.rglob("outcome.json")) == []


def test_a_lock_bounce_refuses_loudly_but_writes_no_outcome(sessions):
    # Losing the flock is not an attempt, it is a bounce off someone else's, so
    # it leaves no machine record — only the human-forensic REFUSING line. The
    # refusal itself is unchanged: non-zero, and nothing touched.
    d = sessions / SID
    d.mkdir(parents=True)
    fd = os.open(str(d / "reset.lock"), os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        assert ir.main(["--sid", SID, "--session-pid", str(os.getpid())]) == 1
        assert not (d / "outcome.json").exists()
        assert "REFUSING" in (sessions / "inplace-reset.log").read_text()
    finally:
        os.close(fd)


def test_a_lock_bounce_cannot_clobber_the_holders_outcome(sessions):
    # THE RACE THIS PATH EXISTS TO AVOID. flock and the old write_outcome call
    # were milliseconds apart; a holder finishing inside that gap had its real
    # terminal record replaced by the bouncer's "lock_held" — and since 8bbdb9b
    # a lock_held record buys NO re-arm, so the crossing silently lost the retry
    # the holder's abort had earned. Here the holder's record is already on disk
    # (the same ordering, at its worst) and must survive untouched.
    d = sessions / SID
    d.mkdir(parents=True)
    fd = os.open(str(d / "reset.lock"), os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        ir.write_outcome(SID, "aborted", "mid_turn_timeout")   # the holder finishes
        holder = read_outcome(sessions)
        assert ir.main(["--sid", SID, "--session-pid", str(os.getpid())]) == 1
        assert read_outcome(sessions) == holder
    finally:
        os.close(fd)


def test_a_helper_starting_during_the_running_probe_is_not_turned_away(
        sessions, monkeypatch):
    # /self-compact probes reset.lock while the Stop hook's helper may be taking
    # it. The probe is a report: the helper must still run and leave a record.
    import threading
    real_flock = fcntl.flock
    helper_tried = threading.Event()
    helper_rc = []
    monkeypatch.setattr(ir, "kitty_socket", lambda spid: None)

    def helper():
        helper_rc.append(ir.main(["--sid", SID, "--session-pid", str(os.getpid())]))

    def flock(fd, op):
        if threading.current_thread() is not threading.main_thread():
            try:
                return real_flock(fd, op)
            finally:
                helper_tried.set()
        real_flock(fd, op)
        if op & fcntl.LOCK_UN == 0 and not helper_rc:
            t = threading.Thread(target=helper)
            t.start()
            helper_tried.wait(5)
            flock.thread = t

    monkeypatch.setattr(ir.fcntl, "flock", flock)
    (sessions / SID).mkdir(parents=True)
    (sessions / SID / "reset.lock").touch()
    assert ir.reset_in_progress(SID) is False
    flock.thread.join(10)
    assert helper_rc == [1]
    assert read_outcome(sessions)["reason"] == "no_socket"


# --- End-to-end through the kitty seam ----------------------------------------
#
# Only send_text/kitty_socket/resolve_window are stubbed — the drain, the
# handoff wait, the turn gate, the clear confirmation and the marker handling
# all run for real against the fake registry.

def drive_main(monkeypatch, sessions, registry_write, *, still_mid_turn):
    sent = []
    handoff = ir.handoff_path(SID)

    def fake_send(socket, wid, spid, text, submit=False):
        sent.append(text)
        if len(sent) == 1:
            # The session "writes" its handoff at the Write tool call.
            handoff.parent.mkdir(parents=True, exist_ok=True)
            handoff.write_text("# mission\n")
        if text == "/clear" and not still_mid_turn:
            # A real clear starts a NEW session id; the registry is the proof.
            registry_write("idle", sid="post-clear-new-sid")
        return None

    monkeypatch.setattr(ir, "kitty_socket", lambda spid: "fake-sock")
    monkeypatch.setattr(ir, "resolve_window", lambda socket, spid: (7, None))
    monkeypatch.setattr(ir, "send_text", fake_send)
    monkeypatch.setattr(ir.time, "sleep", lambda _s: None)
    if still_mid_turn:
        registry_write("busy")
        # Collapse the (unchanged) 120s turn gate so the test is instant.
        monkeypatch.setattr(ir, "CLEAR_IDLE_WAIT_SECONDS", 0)
    else:
        registry_write("idle")
    rc = ir.main(["--sid", SID, "--session-pid", str(os.getpid())])
    return rc, sent


def test_mid_turn_abort_writes_outcome_and_keeps_marker(
        sessions, registry, monkeypatch):
    # The dominant abort shape in the corpus (7 of ~21): handoff written, but
    # the session is still mid-turn when the turn gate gives up.
    (sessions / SID).mkdir(parents=True, exist_ok=True)
    (sessions / SID / "request.json").write_text("{}")
    rc, sent = drive_main(monkeypatch, sessions, registry, still_mid_turn=True)
    assert rc == 1
    o = read_outcome(sessions)
    assert o["status"] == "aborted"
    assert o["reason"] == "mid_turn_timeout"
    # Abort interplay unchanged: the marker is deliberately KEPT (idle-handoff
    # picks it up after session exit) and no /clear was ever sent.
    assert (sessions / SID / "request.json").exists()
    assert "/clear" not in sent


def test_successful_reset_writes_ok_outcome_and_consumes_marker(
        sessions, registry, monkeypatch):
    (sessions / SID).mkdir(parents=True, exist_ok=True)
    (sessions / SID / "request.json").write_text("{}")
    rc, sent = drive_main(monkeypatch, sessions, registry, still_mid_turn=False)
    assert rc == 0
    assert read_outcome(sessions)["status"] == "ok"
    # Success interplay unchanged: marker renamed so the fork path cannot
    # double-act on this session.
    assert not (sessions / SID / "request.json").exists()
    assert (sessions / SID / "consumed.json").exists()
    assert sent[1] == "/clear"


@pytest.fixture
def waiter(tmp_path):
    """A background `wait-for pr 406` stand-in, a child of this (session) pid."""
    import subprocess
    script = tmp_path / "wait-for"
    procs = []

    def start(seconds):
        script.write_text(f"#!/bin/sh\nsleep {seconds}\n")
        p = subprocess.Popen(["bash", "-p", str(script), "pr", "406"])
        procs.append(p)
        return p

    yield start
    for p in procs:
        p.kill()
        p.wait()


def test_the_handoff_is_requested_only_after_a_waiter_reports(
        sessions, registry, monkeypatch, waiter):
    proc = waiter(1)
    waiter_done_at_first_send = []

    def watch(socket, wid, spid, text, submit=False):
        waiter_done_at_first_send.append(proc.poll() is not None)

    monkeypatch.setattr(ir, "kitty_socket", lambda spid: "fake-sock")
    monkeypatch.setattr(ir, "resolve_window", lambda socket, spid: (7, None))
    monkeypatch.setattr(ir, "send_text", watch)
    monkeypatch.setattr(ir, "SUBAGENT_POLL_SECONDS", 0.1)
    monkeypatch.setattr(ir, "WRITE_IDLE_GRACE_SECONDS", 0)
    registry("idle")
    # No handoff ever appears, so this aborts; what matters is when it asked.
    assert ir.main(["--sid", SID, "--session-pid", str(os.getpid())]) == 1
    assert waiter_done_at_first_send[:1] == [True]


def transcript_entry(block):
    return json.dumps({"type": "assistant", "message": {
        "role": "assistant", "stop_reason": "tool_use", "content": [block]}}) + "\n"


def drive_with_late_waiter(monkeypatch, registry, waiter, seconds, ends_in_turn=False):
    """A session that arms a `wait-for` in the turn the handoff request wakes."""
    handoff = ir.handoff_path(SID)
    project = Path.home() / ".claude" / "projects" / "-some-project"
    project.mkdir(parents=True, exist_ok=True)
    sent, late, done_at_clear = [], [], []

    def fake_send(socket, wid, spid, text, submit=False):
        if text == "/clear":
            done_at_clear.append(late[0].poll() is not None)
            registry("idle", sid="post-clear-new-sid")
        elif text.startswith("Your context is about to be cleared"):
            if not late:
                with (project / f"{SID}.jsonl").open("a") as t:
                    t.write(transcript_entry({
                        "type": "tool_use", "id": "toolu_late", "name": "Bash",
                        "input": {"command": "~/.claude/scripts/wait-for pr 406 --merged",
                                  "run_in_background": True}}))
                late.append(waiter(seconds))
            handoff.parent.mkdir(parents=True, exist_ok=True)
            handoff.write_text(f"# mission {len(sent)}\n")
            if ends_in_turn:
                late[0].wait()
        sent.append(text)
        return None

    monkeypatch.setattr(ir, "kitty_socket", lambda spid: "fake-sock")
    monkeypatch.setattr(ir, "resolve_window", lambda socket, spid: (7, None))
    monkeypatch.setattr(ir, "send_text", fake_send)
    monkeypatch.setattr(ir, "SUBAGENT_POLL_SECONDS", 0.1)
    for name in ("TURN_SETTLE_SECONDS", "CLEAR_SETTLE_SECONDS"):
        monkeypatch.setattr(ir, name, 0)
    registry("idle")
    rc = ir.main(["--sid", SID, "--session-pid", str(os.getpid())])
    return rc, sent, done_at_clear


def test_a_waiter_armed_after_the_handoff_request_holds_the_clear(
        sessions, registry, monkeypatch, waiter):
    # e.g. a `wait-for pr N --merged` started in the turn a finishing waiter woke.
    rc, sent, done_at_clear = drive_with_late_waiter(monkeypatch, registry, waiter, 1)
    assert rc == 0
    assert done_at_clear == [True]
    # The first handoff predates the waiter's result; the one resumed from must not.
    assert sum(t.startswith("Your context is about to be cleared") for t in sent) == 2


def test_a_waiter_that_ends_inside_the_handoff_turn_gets_a_fresh_handoff(
        sessions, registry, monkeypatch, waiter):
    # e.g. `wait-for pr N --merged` on a PR that had already merged: it reports
    # after the handoff was written and is gone before the turn ends.
    rc, sent, _ = drive_with_late_waiter(monkeypatch, registry, waiter, 0,
                                         ends_in_turn=True)
    assert rc == 0
    assert sum(t.startswith("Your context is about to be cleared") for t in sent) == 2


def test_a_subagent_that_ends_inside_the_handoff_turn_gets_a_fresh_handoff(
        sessions, registry, monkeypatch):
    handoff = ir.handoff_path(SID)
    subagents = Path.home() / ".claude" / "projects" / "-some-project" / SID / "subagents"
    sent = []

    def fake_send(socket, wid, spid, text, submit=False):
        if text == "/clear":
            registry("idle", sid="post-clear-new-sid")
        elif text.startswith("Your context is about to be cleared"):
            if not subagents.exists():
                subagents.mkdir(parents=True)
                (subagents / "agent-late.jsonl").write_text(json.dumps({"message": {
                    "role": "assistant", "stop_reason": "end_turn",
                    "content": [{"type": "text", "text": "result"}]}}) + "\n")
            handoff.parent.mkdir(parents=True, exist_ok=True)
            handoff.write_text(f"# mission {len(sent)}\n")
        sent.append(text)
        return None

    monkeypatch.setattr(ir, "kitty_socket", lambda spid: "fake-sock")
    monkeypatch.setattr(ir, "resolve_window", lambda socket, spid: (7, None))
    monkeypatch.setattr(ir, "send_text", fake_send)
    monkeypatch.setattr(ir.time, "sleep", lambda _s: None)
    registry("idle")
    assert ir.main(["--sid", SID, "--session-pid", str(os.getpid())]) == 0
    assert sum(t.startswith("Your context is about to be cleared") for t in sent) == 2


def test_a_waiter_launched_as_the_drain_returns_gets_a_fresh_handoff(
        sessions, registry, monkeypatch):
    handoff = ir.handoff_path(SID)
    transcript = Path.home() / ".claude" / "projects" / "-some-project" / f"{SID}.jsonl"
    transcript.parent.mkdir(parents=True, exist_ok=True)
    real_drain, sent = ir.drain, []

    def drain_then_launch(sid, spid, deadline):
        reason = real_drain(sid, spid, deadline)
        if not transcript.exists():
            transcript.write_text(transcript_entry({
                "type": "tool_use", "id": "toolu_gap", "name": "Bash",
                "input": {"command": "~/.claude/scripts/wait-for pr 406 --merged",
                          "run_in_background": True}}))
        return reason

    def fake_send(socket, wid, spid, text, submit=False):
        sent.append(text)
        if text == "/clear":
            registry("idle", sid="post-clear-new-sid")
        elif text.startswith("Your context is about to be cleared"):
            handoff.parent.mkdir(parents=True, exist_ok=True)
            handoff.write_text(f"# mission {len(sent)}\n")
        return None

    monkeypatch.setattr(ir, "drain", drain_then_launch)
    monkeypatch.setattr(ir, "kitty_socket", lambda spid: "fake-sock")
    monkeypatch.setattr(ir, "resolve_window", lambda socket, spid: (7, None))
    monkeypatch.setattr(ir, "send_text", fake_send)
    monkeypatch.setattr(ir.time, "sleep", lambda _s: None)
    registry("idle")
    assert ir.main(["--sid", SID, "--session-pid", str(os.getpid())]) == 0
    assert sum(t.startswith("Your context is about to be cleared") for t in sent) == 2


def drive_with_a_launch_every_handoff(monkeypatch, registry, command, background):
    """Every handoff turn logs one Bash call. Past 10 requests the send fails, so
    a reset that never stops asking ends instead of hanging the suite."""
    handoff = ir.handoff_path(SID)
    project = Path.home() / ".claude" / "projects" / "-some-project"
    project.mkdir(parents=True, exist_ok=True)
    sent = []

    def fake_send(socket, wid, spid, text, submit=False):
        sent.append(text)
        if text == "/clear":
            registry("idle", sid="post-clear-new-sid")
        elif text.startswith("Your context is about to be cleared"):
            if len(sent) > 10:
                return "test breaker: the reset kept asking for handoffs"
            with (project / f"{SID}.jsonl").open("a") as t:
                t.write(transcript_entry({
                    "type": "tool_use", "id": f"toolu_{len(sent)}", "name": "Bash",
                    "input": {"command": command, "run_in_background": background}}))
            handoff.parent.mkdir(parents=True, exist_ok=True)
            handoff.write_text(f"# mission {len(sent)}\n")
        return None

    monkeypatch.setattr(ir, "kitty_socket", lambda spid: "fake-sock")
    monkeypatch.setattr(ir, "resolve_window", lambda socket, spid: (7, None))
    monkeypatch.setattr(ir, "send_text", fake_send)
    monkeypatch.setattr(ir.time, "sleep", lambda _s: None)
    registry("idle")
    rc = ir.main(["--sid", SID, "--session-pid", str(os.getpid())])
    return rc, [t for t in sent if t.startswith("Your context is about to be cleared")], sent


def test_a_handoff_written_through_a_heredoc_naming_a_waiter_clears(
        sessions, registry, monkeypatch):
    heredoc = ("cat > ~/.claude/sessions/handoff.md <<'EOF'\n# Mission\n"
               "Next: ~/.claude/scripts/wait-for pr 124 --merged\nEOF")
    rc, requests, _ = drive_with_a_launch_every_handoff(
        monkeypatch, registry, heredoc, background=False)
    assert (rc, len(requests)) == (0, 1)


def test_a_background_heredoc_quoting_a_shell_wrapped_waiter_clears(
        sessions, registry, monkeypatch):
    heredoc = ("cat > ~/.claude/sessions/handoff.md <<'EOF'\n# Mission\n"
               "sh -c 'wait-for pr 406 --merged'\nEOF")
    rc, requests, _ = drive_with_a_launch_every_handoff(
        monkeypatch, registry, heredoc, background=True)
    assert (rc, len(requests)) == (0, 1)


def test_work_launched_in_every_handoff_turn_ends_in_a_refusal(
        sessions, registry, monkeypatch):
    rc, requests, sent = drive_with_a_launch_every_handoff(
        monkeypatch, registry, "~/.claude/scripts/wait-for pr 406 --merged", background=True)
    assert rc == 1
    assert len(requests) == ir.HANDOFF_ROUNDS_CAP
    assert "/clear" not in sent
    assert read_outcome(sessions) | {"at": 0} == {
        "status": "aborted", "reason": "handoff_rounds_cap", "at": 0}


def test_a_late_waiter_outlasting_the_ceiling_refuses_the_clear(
        sessions, registry, monkeypatch, waiter):
    monkeypatch.setattr(ir, "SUBAGENT_WAIT_CAP_SECONDS", 0.5)
    rc, sent, _ = drive_with_late_waiter(monkeypatch, registry, waiter, 30)
    assert rc == 1
    assert "/clear" not in sent
    assert read_outcome(sessions)["reason"] == "waiter_drain_ceiling"


def test_a_waiter_outlasting_the_ceiling_refuses_the_reset(
        sessions, registry, monkeypatch, waiter):
    waiter(30)
    monkeypatch.setattr(ir, "SUBAGENT_WAIT_CAP_SECONDS", 0)
    rc, sent = drive_main(monkeypatch, sessions, registry, still_mid_turn=False)
    assert rc == 1
    assert sent == []
    assert read_outcome(sessions)["reason"] == "waiter_drain_ceiling"
