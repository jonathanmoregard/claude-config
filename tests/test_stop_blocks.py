"""tests/agent-e2e/_lib/stop_blocks.py: the reask-* graders count Stop-hook
blocks from the stream-json record, never from arbitrary transcript text."""

import json
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
LIB = REPO / "tests" / "agent-e2e" / "_lib"
sys.path.insert(0, str(LIB))

from stop_blocks import blocked, stops  # noqa: E402

ASK = "Ask guard: this reply asks something it does not spell out here"
NIGHT = "The user is likely asleep"


def user_text(text: str) -> str:
    return json.dumps({"type": "user", "message": {"role": "user", "content": [{"type": "text", "text": text}]}})


def assistant(text: str = "reply") -> str:
    return json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}})


def tool_result(text: str) -> str:
    return json.dumps({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "t1", "content": text}]}})


def notice(text: str) -> str:
    return json.dumps({"type": "system", "subtype": "informational", "content": "Stop says: " + text})


def test_a_stop_block_counts():
    lines = [assistant(), user_text("Stop hook feedback:\n" + ASK + ":\n- x")]
    assert blocked(stops(lines), ASK)


def test_the_reason_quoted_in_a_tool_result_or_reply_or_notice_does_not():
    lines = [
        assistant("the hook says " + ASK),
        tool_result('reason: `' + ASK + ':${quoted}`'),
        tool_result("Stop hook feedback:\n" + ASK),
        notice("Ask guard: this reply still asks something"),
        "\"a JSON string line\"",
        "not json",
    ]
    assert not blocked(stops(lines), ASK)


def test_a_co_block_needs_both_hooks_on_the_same_stop():
    same = [assistant(), user_text("Stop hook feedback:\n" + NIGHT + " ..."),
            user_text("Stop hook feedback:\n" + ASK + ":\n- x")]
    apart = [assistant(), user_text("Stop hook feedback:\n" + NIGHT + " ..."),
             assistant(), user_text("Stop hook feedback:\n" + ASK + ":\n- x")]
    assert blocked(stops(same), ASK, NIGHT)
    assert not blocked(stops(apart), ASK, NIGHT)
    assert blocked(stops(apart), ASK)


def run_cli(run: Path, *openings: str) -> int:
    return subprocess.run([sys.executable, "-I", str(LIB / "stop_blocks.py"), str(run), *openings],
                          capture_output=True, text=True, timeout=30).returncode


def test_cli_exit_codes(tmp_path):
    (tmp_path / "transcript.jsonl").write_text(
        "\n".join([assistant(), user_text("Stop hook feedback:\n" + ASK)]) + "\n")
    assert run_cli(tmp_path, ASK) == 0
    assert run_cli(tmp_path, ASK, NIGHT) == 1
    empty = tmp_path / "empty"
    empty.mkdir()
    # No record of blocks is no verdict, never "no block".
    assert run_cli(empty, ASK) == 2
    (empty / "transcript.jsonl").write_text("")
    assert run_cli(empty, ASK) == 2


def test_a_block_past_8_mib_is_still_found(tmp_path):
    # A size cap on the read turned a late block into "no block" (CodeRabbit, PR #133).
    big = json.dumps({"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": "t1", "content": "x" * (9 * 1024 * 1024)}]}})
    (tmp_path / "transcript.jsonl").write_text(
        "\n".join([big, assistant(), user_text("Stop hook feedback:\n" + ASK)]) + "\n")
    assert run_cli(tmp_path, ASK) == 0
