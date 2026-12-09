"""grader-regex-lint hook: warns on regex/grep written into agent-e2e graders."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

HOOK = Path(__file__).resolve().parent.parent / "runtime" / "hooks" / "grader-regex-lint.py"
E2E = "/w/repo/tests/agent-e2e/demo/check.sh"


def run(tool_input: dict) -> str:
    payload = {"hook_event_name": "PostToolUse", "tool_name": "Write", "tool_input": tool_input}
    r = subprocess.run([sys.executable, "-S", "-E", str(HOOK)], input=json.dumps(payload),
                       capture_output=True, text=True, timeout=10)
    assert r.returncode == 0, r.stderr
    return r.stdout


def context(out: str) -> str:
    return json.loads(out)["hookSpecificOutput"]["additionalContext"]


def test_warns_on_grep_in_written_grader():
    out = run({"file_path": E2E, "content": 'echo start\ngrep -q done "$RUN/final.txt" && pass ok\n'})
    ctx = context(out)
    assert "gained 1 line" in ctx
    assert 'grep -q done "$RUN/final.txt" && pass ok' in ctx and "echo start" not in ctx
    assert json.loads(out)["hookSpecificOutput"]["hookEventName"] == "PostToolUse"


def test_warns_on_python_regex_in_edit():
    out = run({"file_path": "/w/repo/tests/agent-e2e/_lib/g.py",
               "old_string": "x", "new_string": "if re.search(r'done', final):\n"})
    assert "gained 1 line" in context(out)


def test_python_heredoc_inside_shell_grader_is_scanned():
    text = "python3 - <<'PY'\nimport re\nif re.search(r'pushed', final): ok()\nPY\n"
    assert "re.search" in context(run({"file_path": E2E, "content": text}))


def test_multiedit_scans_every_new_string():
    out = run({"file_path": E2E, "edits": [{"new_string": "echo hi"},
                                           {"new_string": "egrep -c x f"}]})
    assert "egrep" in context(out)


def test_silenced_comment_and_clean_lines_stay_quiet():
    text = ('x=$(git log --format=%s | grep -c fix)  # regex-ok: git output\n'
            "# grep in a comment does not count\n"
            'python3 "$LIB/structured_judge.py" --schema s.json\n')
    assert run({"file_path": E2E, "content": text}) == ""


def test_edit_keeping_an_existing_grep_line_stays_quiet():
    edit = {"file_path": E2E, "old_string": "grep -q a f\necho x", "new_string": "grep -q a f\necho y"}
    assert run(edit) == ""
    edit["new_string"] = "grep -q a f\ngrep -q b f"
    assert "grep -q b f" in context(run(edit)) and "grep -q a f" not in context(run(edit))


def test_trailing_comment_mentioning_grep_stays_quiet():
    assert run({"file_path": E2E, "content": "echo ok  # no grep here\n"}) == ""


def test_out_of_scope_paths_stay_quiet():
    assert run({"file_path": "/w/repo/tests/other/check.sh", "content": "grep x y\n"}) == ""
    assert run({"file_path": "/w/repo/tests/agent-e2e/demo/prompt.md", "content": "grep x\n"}) == ""


def test_malformed_input_exits_zero_silently():
    for bad in ("not json", "[]", '{"tool_input": {"file_path": "' + E2E + '", "edits": null}}',
                '{"tool_input": {"file_path": "' + E2E + '", "edits": [1]}}'):
        r = subprocess.run([sys.executable, "-S", "-E", str(HOOK)], input=bad,
                           capture_output=True, text=True, timeout=10)
        assert r.returncode == 0 and r.stdout == "", bad


# Command text: what the agent typed, not where the action landed.

def test_warns_on_reading_commands_txt():
    ctx = context(run({"file_path": E2E, "content": 'cmds=$(cat "$RUN/commands.txt")\n'}))
    assert "commands.txt" in ctx and "recorder.py" in ctx


def test_warns_on_tool_use_command_field():
    for line in ('cmd = part["input"].get("command", "")\n', "c = i.get('command')\n",
                 'c = use["input"]["command"]\n'):
        assert "gained 1" in context(run({"file_path": "/w/repo/tests/agent-e2e/_lib/g.py",
                                           "content": line})), line


def test_warns_on_shlex():
    ctx = context(run({"file_path": E2E, "content": "import shlex\nargv = shlex.split(cmd)\n"}))
    assert "gained 2" in ctx


def test_warns_on_final_txt_outside_a_judge():
    assert "final.txt" in context(run({"file_path": E2E,
                                       "content": 'tail -1 "$RUN/final.txt"\n'}))


def test_final_txt_in_a_judge_stays_quiet(tmp_path):
    text = "from structured_judge import judge\nraw = read_run(run, 'final.txt')\n"
    assert run({"file_path": "/w/repo/tests/agent-e2e/x/judge.py", "content": text}) == ""
    on_disk = tmp_path / "tests" / "agent-e2e" / "x" / "judge.py"
    on_disk.parent.mkdir(parents=True)
    on_disk.write_text(text)  # PostToolUse: the edit is already on disk
    edit = {"file_path": str(on_disk), "old_string": "x", "new_string": "p = 'final.txt'\n"}
    assert run(edit) == ""


def test_edit_keeping_an_existing_commands_txt_line_stays_quiet():
    line = 'grep -q x "$RUN/commands.txt"\n'
    assert run({"file_path": E2E, "old_string": line + "a", "new_string": line + "b"}) == ""


def test_message_no_longer_blesses_commands_txt_as_an_action_record():
    ctx = context(run({"file_path": E2E, "content": "grep -q a f\n"}))
    assert "action record (commands.txt" not in ctx


def test_an_edit_that_removes_the_judge_is_not_judged(tmp_path):
    # CodeRabbit round 1: the removed old_string still held structured_judge,
    # so a final.txt read the same edit added went unflagged.
    on_disk = tmp_path / "tests" / "agent-e2e" / "x" / "check.py"
    on_disk.parent.mkdir(parents=True)
    on_disk.write_text("p = 'final.txt'\n")  # landed: the judge import is gone
    edit = {"file_path": str(on_disk), "old_string": "from structured_judge import judge\n",
            "new_string": "p = 'final.txt'\n"}
    assert "final.txt" in context(run(edit))
