"""hooks/plan-gate.py: code edits beyond a variable-sized change wait for a CONSULT plan."""
from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
HOOK = ROOT / "runtime/hooks/plan-gate.py"
SID = "11111111-2222-3333-4444-555555555555"


def run(payload: object, state: pathlib.Path, home: pathlib.Path, **env: str) -> tuple[int, dict | None]:
    full_env = {"PATH": os.environ["PATH"], "HOME": str(home), "CLAUDE_PLAN_GATE_STATE": str(state),
                "CLAUDE_CODE_ENTRYPOINT": "cli", **env}
    raw = payload if isinstance(payload, str) else json.dumps(payload)
    proc = subprocess.run([sys.executable, "-S", "-E", str(HOOK)], input=raw, capture_output=True,
                          text=True, env=full_env, timeout=10)
    out = json.loads(proc.stdout) if proc.stdout.strip().startswith("{") else None
    return proc.returncode, out


def denied(out: dict | None) -> bool:
    return bool(out) and out["hookSpecificOutput"]["permissionDecision"] == "deny"


_ids = iter(range(10**6))


def edit(path: str, old: str, new: str, **extra: object) -> dict:
    return {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Edit",
            "tool_use_id": f"toolu_{next(_ids)}",
            "tool_input": {"file_path": path, "old_string": old, "new_string": new}, **extra}


def consult(prompt: str = "CONSULT dispatch. Give the topwit move.", agent: str = "advisor",
            status: str = "async_launched") -> dict:
    return {"session_id": SID, "hook_event_name": "PostToolUse", "tool_name": "Agent",
            "tool_input": {"subagent_type": agent, "prompt": prompt, "description": "x"},
            "tool_response": {"status": status}}


@pytest.fixture
def env(tmp_path: pathlib.Path):
    # HOME outside /tmp, so the HOME-based exempt roots are tested on their own
    # rather than passing through the /tmp root. Nothing needs to exist there.
    return tmp_path / "state", pathlib.Path("/nonexistent-plan-gate-home/u")


def big(n: int) -> str:
    return "\n".join(f"line {i}" for i in range(n))


def test_one_line_change_passes(env):
    state, home = env
    code, out = run(edit(f"/srv/proj/app.py", "DEBUG = False", "DEBUG = True"), state, home)
    assert code == 0 and out is None


def test_large_edit_without_plan_is_denied(env):
    state, home = env
    code, out = run(edit(f"/srv/proj/app.py", "x = 1", big(10)), state, home)
    assert denied(out)
    reason = out["hookSpecificOutput"]["permissionDecisionReason"]
    assert "CONSULT dispatch" in reason and "advisor" in reason


def test_consult_unlocks_session(env):
    state, home = env
    run(consult(), state, home)
    code, out = run(edit(f"/srv/proj/app.py", "x = 1", big(40)), state, home)
    assert out is None


@pytest.mark.parametrize("status", ["completed", "async_launched"])
def test_consult_counts_on_launch_and_completion(env, status):
    state, home = env
    run(consult(status=status), state, home)
    assert run(edit(f"/srv/proj/a.py", "", big(10)), state, home)[1] is None


@pytest.mark.parametrize("kwargs", [
    {"agent": "worker-easy"},
    {"prompt": "Review this diff. CONSULT dispatch later."},
    {"status": "error"},
])
def test_non_consult_dispatch_does_not_unlock(env, kwargs):
    state, home = env
    run(consult(**kwargs), state, home)
    assert denied(run(edit(f"/srv/proj/a.py", "", big(10)), state, home)[1])


def test_plan_is_per_session(env):
    state, home = env
    run(consult(), state, home)
    other = edit(f"/srv/proj/a.py", "", big(10))
    other["session_id"] = "other-session"
    assert denied(run(other, state, home)[1])


def test_each_edit_is_judged_alone(env):
    state, home = env
    for i in range(10):  # no cross-edit budget: small edits never accumulate
        assert run(edit("/srv/proj/a.py", f"a{i}\nb{i}", f"c{i}\nd{i}"), state, home)[1] is None
    assert denied(run(edit("/srv/proj/a.py", "", big(3)), state, home)[1])


def test_two_line_edit_is_the_limit(env):
    state, home = env
    assert run(edit("/srv/proj/a.py", "a\nb", "c\nd"), state, home)[1] is None
    assert denied(run(edit("/srv/proj/a.py", "a\nb\nc", "d\ne\nf"), state, home)[1])


def test_replace_all_is_over_the_limit(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "m.py"
        target.write_text("x = a + a + a\n")
        payload = edit(str(target), "a", "b")
        payload["tool_input"]["replace_all"] = True
        assert denied(run(payload, state, home)[1])


def test_write_over_huge_file_is_over_the_limit(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "huge.py"
        target.write_text("x = 1\n" * 1_000_000)
        payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Write",
                   "tool_input": {"file_path": str(target), "content": "x = 1\n" * 1_000_000}}
        assert denied(run(payload, state, home)[1])


def test_edit_never_reads_the_file(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "big.py"
        target.write_text("\n".join(f"x{i} = {i}" for i in range(3000)) + "\n")
        target.chmod(0)
        assert run(edit(str(target), "x5 = 5\nx6 = 6", "x5 = 50\nx6 = 60"), state, home)[1] is None
        assert denied(run(edit(str(target), "x5 = 5", "x5 = 50\ny = 1\nz = 2"), state, home)[1])


def test_replace_all_counts_every_occurrence(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "m.py"
        target.write_text("foo\n" * 50)
        payload = edit(str(target), "foo", "bar")
        payload["tool_input"]["replace_all"] = True
        assert denied(run(payload, state, home)[1])
        single = edit(str(target), "foo", "bar")
        assert run(single, state, home)[1] is None


def test_multiedit_replace_all_counts_every_line(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "m.py"
        target.write_text("foo\n" * 50)
        payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "MultiEdit",
                   "tool_input": {"file_path": str(target),
                                  "edits": [{"old_string": "foo", "new_string": "bar", "replace_all": True}]}}
        assert denied(run(payload, state, home)[1])


def test_dotdot_out_of_exempt_root_is_gated(env):
    state, home = env
    assert denied(run(edit("/tmp/../srv/proj/a.py", "", big(10)), state, home)[1])


@pytest.mark.parametrize("path", [
    "README.md", "notes.txt", "docs/guide.rst",
])
def test_prose_files_are_exempt(env, path):
    state, home = env
    assert run(edit(f"/srv/proj/{path}", "", big(50)), state, home)[1] is None


def test_scratch_and_notes_dirs_are_exempt(env):
    state, home = env
    for p in ["/tmp/x/script.py", f"{home}/.local/state/claude-tasks/repo/tool.py",
              f"{home}/.claude/projects/p/memory/x.py"]:
        assert run(edit(p, "", big(50)), state, home)[1] is None, p


def test_symlink_out_of_exempt_root_is_gated(env, tmp_path):
    state, home = env
    link = tmp_path / "link.py"  # under /tmp, exempt by name
    link.symlink_to("/srv/proj/a.py")
    assert denied(run(edit(str(link), "", big(10)), state, home)[1])
    prose = tmp_path / "notes.md"
    prose.symlink_to("/srv/proj/b.py")
    assert denied(run(edit(str(prose), "", big(10)), state, home)[1])


def test_large_file_small_change_is_fast_and_exact(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "big.py"
        body = ["x = 1"] * 20000
        target.write_text("\n".join(body) + "\n")
        one = body[:10000] + ["x = 2"] + body[10001:]
        payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Write",
                   "tool_input": {"file_path": str(target), "content": "\n".join(one) + "\n"}}
        start = time.monotonic()
        assert run(payload, state, home)[1] is None
        scattered = list(one)
        scattered[50] = scattered[19950] = "x = 3"
        payload["tool_input"]["content"] = "\n".join(scattered) + "\n"
        assert denied(run(payload, state, home)[1])
        assert time.monotonic() - start < 4


def test_distinct_lines_rewrite_is_fast(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "alt.py"
        target.write_text("\n".join(x for i in range(500) for x in (f"a{i}", "")) + "\n")
        payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Write",
                   "tool_input": {"file_path": str(target),
                                  "content": "\n".join(x for i in range(500) for x in (f"b{i}", ""))}}
        start = time.monotonic()
        assert denied(run(payload, state, home)[1])
        assert time.monotonic() - start < 2


def test_write_new_file_counts_all_lines(env):
    state, home = env
    payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Write",
               "tool_input": {"file_path": f"/srv/proj/new.py", "content": big(30)}}
    assert denied(run(payload, state, home)[1])


def test_write_over_existing_file_counts_diff(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "cfg.py"
        target.write_text(big(30) + "\nFLAG = 0\n")
        small = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Write",
                 "tool_input": {"file_path": str(target), "content": big(30) + "\nFLAG = 1\n"}}
        assert run(small, state, home)[1] is None
        large = {**small, "tool_input": {"file_path": str(target), "content": big(5)}}
        assert denied(run(large, state, home)[1])


def test_multiedit_sums_edits(env):
    state, home = env
    payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "MultiEdit",
               "tool_input": {"file_path": f"/srv/proj/a.py",
                              "edits": [{"old_string": "a", "new_string": "b"},
                                        {"old_string": "c", "new_string": "d"},
                                        {"old_string": "e", "new_string": "f"}]}}
    assert denied(run(payload, state, home)[1])


def test_multiedit_far_apart_counts_only_changed_lines(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "big.py"
        target.write_text("\n".join(f"x{i} = {i}" for i in range(3000)) + "\n")
        payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "MultiEdit",
                   "tool_input": {"file_path": str(target),
                                  "edits": [{"old_string": "x10 = 10", "new_string": "x10 = 11"},
                                            {"old_string": "x2900 = 2900", "new_string": "x2900 = 1"}]}}
        assert run(payload, state, home)[1] is None
        payload["tool_input"]["edits"].append({"old_string": "x1500 = 1500", "new_string": "x1500 = 1"})
        assert denied(run(payload, state, home)[1])


def test_reorder_of_large_region_is_denied(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "big.py"
        lines = [f"x{i} = {i}" for i in range(3000)]
        target.write_text("\n".join(lines) + "\n")
        moved = lines[:10] + lines[610:2990] + lines[10:610] + lines[2990:]
        payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Write",
                   "tool_input": {"file_path": str(target), "content": "\n".join(moved) + "\n"}}
        start = time.monotonic()
        assert denied(run(payload, state, home)[1])
        assert time.monotonic() - start < 4


def test_large_region_counts_deletes_and_inserts_apart(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        target = pathlib.Path(d) / "big.py"
        lines = [f"x{i} = {i}" for i in range(3000)]
        target.write_text("\n".join(lines) + "\n")
        shifted = lines[:10] + lines[12:2990] + ["y1 = 0", "y2 = 0"] + lines[2990:]
        payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "Write",
                   "tool_input": {"file_path": str(target), "content": "\n".join(shifted) + "\n"}}
        assert denied(run(payload, state, home)[1])


def test_non_regular_target_is_not_read(env):
    state, home = env
    with tempfile.TemporaryDirectory(dir=ROOT) as d:
        fifo = pathlib.Path(d) / "pipe.py"
        os.mkfifo(fifo)
        start = time.monotonic()
        assert run(edit(str(fifo), "a", "b"), state, home)[1] is None
        assert denied(run(edit(str(fifo), "a\nb\nc", "d\ne\nf"), state, home)[1])
        assert time.monotonic() - start < 4


def test_notebook_counts_new_source(env):
    state, home = env
    payload = {"session_id": SID, "hook_event_name": "PreToolUse", "tool_name": "NotebookEdit",
               "tool_input": {"notebook_path": f"/srv/proj/n.ipynb", "new_source": big(10)}}
    assert denied(run(payload, state, home)[1])


def test_context_lines_are_not_counted(env):
    state, home = env
    old = big(20) + "\nVALUE = 1"
    new = big(20) + "\nVALUE = 2"
    assert run(edit(f"/srv/proj/a.py", old, new), state, home)[1] is None


def test_headless_is_off_by_default_and_flag_turns_it_on(env):
    state, home = env
    payload = edit(f"/srv/proj/a.py", "", big(10))
    assert run(payload, state, home, CLAUDE_CODE_ENTRYPOINT="sdk-cli")[1] is None
    assert denied(run(payload, state, home, CLAUDE_CODE_ENTRYPOINT="sdk-cli", CLAUDE_PLAN_GATE="1")[1])
    assert run(payload, state, home, CLAUDE_PLAN_GATE="0")[1] is None


@pytest.mark.parametrize("raw", ["", "not json", "[]", json.dumps({"hook_event_name": "PreToolUse"}),
                                 json.dumps({"session_id": "../etc", "hook_event_name": "PreToolUse",
                                             "tool_name": "Edit", "tool_input": {}})])
def test_garbage_fails_open(env, raw):
    state, home = env
    code, out = run(raw, state, home)
    assert code == 0 and out is None


def test_unwritable_state_fails_open_on_consult_and_still_gates(env):
    state, home = env
    state.write_text("not a directory")  # marker cannot be created
    assert run(consult(), state, home) == (0, None)
    assert denied(run(edit("/srv/proj/a.py", "", big(10)), state, home)[1])
