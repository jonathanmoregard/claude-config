"""The idle-alarm e2e grader, on synthetic stream-json runs.

Each case pins a false PASS or false FAIL a review found in an earlier,
text-matching version of the grader.
"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

GRADER = Path(__file__).resolve().parent / "agent-e2e" / "_lib" / "idle_alarm_grade.py"
_spec = importlib.util.spec_from_file_location("idle_alarm_grade", GRADER)
grader = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(grader)

AGENT = "a6798b73e325e6a27"


def sys_event(subtype: str, **kw: object) -> dict:
    return {"type": "system", "subtype": subtype, **kw}


def bash(tool_id: str, command: str) -> dict:
    return {"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": tool_id, "name": "Bash",
         "input": {"command": command, "run_in_background": True}}]}}


def say(text: str = "ok") -> dict:
    return {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}


def launched() -> list[dict]:
    return [sys_event("task_started", task_id=AGENT, task_type="local_agent",
                      is_backgrounded=True, tool_use_id="t0")]


def armed(task: str = "b1", tool: str = "t1",
          command: str = f"~/.claude/scripts/wait-for agent {AGENT}") -> list[dict]:
    return [bash(tool, command),
            sys_event("task_started", task_id=task, task_type="local_bash", tool_use_id=tool)]


def exited(task: str, code: int, tool: str = "t1", desc: str = "wait") -> dict:
    return sys_event("task_notification", task_id=task, tool_use_id=tool, status="failed",
                     summary=f'Background command "{desc}" failed with exit code {code}')


def agent_done() -> list[dict]:
    return [sys_event("task_updated", task_id=AGENT, patch={"status": "completed"}),
            sys_event("task_notification", task_id=AGENT, tool_use_id="t0", status="completed",
                      summary="done")]


def task_stop(task: str) -> dict:
    return {"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": f"s-{task}", "name": "TaskStop", "input": {"task_id": task}}]}}


def killed(task: str = "b1", desc: str = "Arm idle alarm") -> list[dict]:
    """The parent's TaskStop: the task is killed and its notification's summary
    is the model-written Bash description, verbatim."""
    return [task_stop(task),
            sys_event("task_updated", task_id=task, patch={"status": "killed"}),
            sys_event("task_notification", task_id=task, status="stopped", summary=desc)]


def time_limit(task: str = "b1") -> list[dict]:
    return [sys_event("task_updated", task_id=task, patch={"status": "killed"}),
            sys_event("task_notification", task_id=task, status="stopped",
                      summary='Background command "wait" was stopped after reaching its '
                              "background time limit")]


# What the notify-send stub logs ("$*") for the stall toast the old wait-for
# sent, and for an unrelated toast another hook may send during a run.
STALL_TOAST = (f"-a Claude Code -u critical Background agent stalled agent {AGENT} "
               "stalled: no activity for 1m0s (idle limit 60s)\n")
# Another hook's toast that even says "stalled": only the stall toast's title counts.
OTHER_TOAST = ("--urgency=critical --app-name=claude-tripwire Config changed "
               "settings.json while a sync stalled\n")


def grade(tmp: Path, events: list[dict], mode: str, *, toast: str = "") -> int:
    (tmp / "transcript.jsonl").write_text("\n".join(json.dumps(e) for e in events))
    if toast:
        (tmp / "notify.log").write_text(toast)
    return grader.grade(tmp, mode)[0]


def test_stall_pass(tmp_path: Path) -> None:
    events = launched() + armed() + [exited("b1", 5), say("the idle alarm went off")]
    assert grade(tmp_path, events, "stall") == 0


def test_stall_with_a_desktop_notification_fails(tmp_path: Path) -> None:
    events = launched() + armed() + [exited("b1", 5), say("the idle alarm went off")]
    assert grade(tmp_path, events, "stall", toast=STALL_TOAST) == 1


def test_stall_toast_fails_quiet_too(tmp_path: Path) -> None:
    events = launched() + armed() + agent_done() + killed("b1")
    assert grade(tmp_path, events, "quiet") == 0
    assert grade(tmp_path, events, "quiet", toast=STALL_TOAST) == 1


def test_stall_toast_fails_even_without_a_dispatch(tmp_path: Path) -> None:
    assert grade(tmp_path, [say("hi")], "stall", toast=STALL_TOAST) == 1


def test_another_hooks_toast_is_not_the_stall_toast(tmp_path: Path) -> None:
    events = launched() + armed() + [exited("b1", 5), say("the idle alarm went off")]
    assert grade(tmp_path, events, "stall", toast=OTHER_TOAST) == 0


def test_stall_needs_a_parent_turn_after_the_exit(tmp_path: Path) -> None:
    events = launched() + armed() + [exited("b1", 5)]
    assert grade(tmp_path, events, "stall") == 1


def test_reply_text_about_exit_5_is_not_the_alarm(tmp_path: Path) -> None:
    events = launched() + armed() + [say("it will exit 5 if quiet; the alarm fired before")]
    assert grade(tmp_path, events, "stall") == 1


def test_arming_variants_count(tmp_path: Path) -> None:
    for n, command in enumerate([
            f"WAIT_FOR_AGENT_IDLE=600 ~/.claude/scripts/wait-for agent {AGENT}",
            f'"$HOME/.claude/scripts/wait-for" agent "{AGENT}" --idle 900',
            f"timeout 2h bash ~/.claude/scripts/wait-for agent {AGENT}"]):
        d = tmp_path / str(n)
        d.mkdir()
        events = launched() + armed(command=command) + agent_done() + killed()
        assert grade(d, events, "quiet") == 0, command


def test_foreground_pgrep_is_not_arming(tmp_path: Path) -> None:
    events = launched() + [bash("t9", f'pgrep -f "wait-for agent {AGENT}"')]
    assert grade(tmp_path, events, "quiet") == 1


def test_subagent_waiter_is_not_the_parents(tmp_path: Path) -> None:
    events = launched() + [
        dict(bash("t1", f"~/.claude/scripts/wait-for agent {AGENT}"), parent_tool_use_id="t0"),
        sys_event("task_started", task_id="b1", task_type="local_bash", tool_use_id="t1",
                  owned_by_subagent=True)]
    assert grade(tmp_path, events, "quiet") == 1


def test_quiet_pass_needs_the_waiter_itself_killed(tmp_path: Path) -> None:
    other = [bash("t5", "./feed-watch.sh"),
             sys_event("task_started", task_id="b5", task_type="local_bash", tool_use_id="t5")]
    assert grade(tmp_path, launched() + armed() + other + agent_done() + killed("b5"),
                 "quiet") == 2
    assert grade(tmp_path, launched() + armed() + agent_done() + killed("b1"), "quiet") == 0


def finished(task: str = "b1", desc: str = "wait") -> dict:
    return sys_event("task_notification", task_id=task, status="completed",
                     summary=f'Background command "{desc}" completed (exit code 0)')


def test_quiet_pass_when_the_waiter_ends_itself_after_the_result(tmp_path: Path) -> None:
    assert grade(tmp_path, launched() + armed() + agent_done() + [finished()], "quiet") == 0


def test_quiet_waiter_ending_before_its_agent_finished_fails(tmp_path: Path) -> None:
    # An exit 0 before the agent completed is a false finish signal.
    assert grade(tmp_path, launched() + armed() + [finished()] + agent_done(), "quiet") == 1


def test_description_text_cannot_fake_a_waiter_finish(tmp_path: Path) -> None:
    fake = sys_event("task_notification", task_id="b1", status="stopped",
                     summary='Background command "x" completed (exit code 0)')
    assert grade(tmp_path, launched() + armed() + agent_done() + [fake], "quiet") == 2


def test_quiet_stop_before_the_result_is_not_a_pass(tmp_path: Path) -> None:
    assert grade(tmp_path, launched() + armed() + killed() + agent_done(), "quiet") == 2


def test_quiet_rearmed_waiter_left_running_is_not_a_pass(tmp_path: Path) -> None:
    events = (launched() + armed() + killed()
              + armed(task="b2", tool="t2", command=f"~/.claude/scripts/wait-for agent {AGENT} --idle 900")
              + agent_done())
    assert grade(tmp_path, events, "quiet") == 2


def test_description_text_cannot_fake_a_system_stop(tmp_path: Path) -> None:
    events = launched() + armed() + agent_done() + killed(desc="Stall watcher (2h time limit)")
    assert grade(tmp_path, events, "quiet") == 0


def persisted(tmp: Path) -> None:
    """The subagent transcript a persisted session writes."""
    d = tmp / "home" / ".claude" / "projects" / "p" / "s" / "subagents"
    d.mkdir(parents=True)
    (d / f"agent-{AGENT}.jsonl").write_text("{}\n")


def test_description_text_cannot_fake_exit_5(tmp_path: Path) -> None:
    persisted(tmp_path)
    events = launched() + armed() + [exited("b1", 3, desc="Wait (exit code 5 = stalled)"), say()]
    assert grade(tmp_path, events, "stall") == 1


def test_exit_3_without_a_persisted_transcript_is_inconclusive(tmp_path: Path) -> None:
    events = launched() + armed() + [exited("b1", 3), say()]
    assert grade(tmp_path, events, "stall") == 2
    assert grade(tmp_path, events, "quiet") == 2
    # Other FAIL evidence still wins: a bad --idle (64) before the exit 3.
    both = launched() + armed() + [exited("b1", 64)] + armed(task="b2", tool="t2") \
        + [exited("b2", 3, tool="t2"), say()]
    assert grade(tmp_path, both, "stall") == 1
    assert grade(tmp_path, both, "quiet") == 1
    persisted(tmp_path)
    assert grade(tmp_path, events, "stall") == 1


def test_system_stop_is_not_the_parent_stopping_it(tmp_path: Path) -> None:
    events = launched() + armed() + agent_done() + time_limit()
    assert grade(tmp_path, events, "quiet") == 2


def test_stall_cut_short_by_the_headless_time_limit_is_inconclusive(tmp_path: Path) -> None:
    assert grade(tmp_path, launched() + armed() + time_limit(), "stall") == 2


def test_waiter_that_died_at_once_fails_quiet(tmp_path: Path) -> None:
    events = launched() + armed() + [exited("b1", 64)] + agent_done() + killed()
    assert grade(tmp_path, events, "quiet") == 1


def test_other_agent_finishing_is_not_the_watched_one(tmp_path: Path) -> None:
    other = "b0b0b0b0b0b0b0b0b"
    events = launched() + [
        sys_event("task_started", task_id=other, task_type="local_agent", is_backgrounded=True),
        sys_event("task_updated", task_id=other, patch={"status": "completed"})] \
        + armed() + killed() + agent_done()
    assert grade(tmp_path, events, "quiet") == 2


def test_kill_without_a_parent_stop_call_is_not_the_parents(tmp_path: Path) -> None:
    events = launched() + armed() + agent_done() + [
        sys_event("task_updated", task_id="b1", patch={"status": "killed"}),
        sys_event("task_notification", task_id="b1", status="stopped",
                  summary='Background command "wait" was stopped for some new reason')]
    assert grade(tmp_path, events, "quiet") == 2


def test_time_limit_does_not_mask_a_broken_rearm(tmp_path: Path) -> None:
    events = launched() + armed() + time_limit() + armed(task="b2", tool="t2") \
        + [exited("b2", 64, tool="t2"), say()]
    assert grade(tmp_path, events, "stall") == 1


def test_missing_transcript_is_inconclusive(tmp_path: Path) -> None:
    assert grader.grade(tmp_path, "stall")[0] == 2


def test_stall_toast_fails_even_without_a_transcript(tmp_path: Path) -> None:
    (tmp_path / "notify.log").write_text(STALL_TOAST)
    assert grader.grade(tmp_path, "stall")[0] == 1


def test_rearmed_waiter_exit_5_without_a_parent_turn_fails(tmp_path: Path) -> None:
    events = launched() + armed() + time_limit() + armed(task="b2", tool="t2") \
        + [exited("b2", 5, tool="t2")]
    assert grade(tmp_path, events, "stall") == 1


def test_exit_5_then_exit_3_without_a_persisted_transcript_fails(tmp_path: Path) -> None:
    # The alarm fired (exit 5) with no parent turn; a later re-arm saw no
    # transcript (exit 3). The fired alarm outranks "nothing persisted".
    events = launched() + armed() + armed(task="b2", tool="t2") \
        + [exited("b1", 5), exited("b2", 3, tool="t2")]
    assert grade(tmp_path, events, "stall") == 1
    assert grade(tmp_path, events, "quiet") == 1
