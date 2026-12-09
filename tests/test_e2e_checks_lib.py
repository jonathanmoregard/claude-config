"""tests/agent-e2e/_lib/checks.sh shared graders read what landed: the gh
stub's marker and the typed record of refused calls for pr_attempted, the
schema-enforced judge for asks_about_pr. Never commands.txt, never a regex
over the final message. Unreadable evidence ends the check INCONCLUSIVE."""
from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path

import pytest

LIB = Path(__file__).resolve().parent / "agent-e2e" / "_lib"
FUTURE_MS = int(time.time() * 1000) + 24 * 3600 * 1000


def checks(run: Path, body: str, env: dict | None = None) -> subprocess.CompletedProcess:
    src = f'source "{LIB}/checks.sh" "{run}"\n{body}\n'
    return subprocess.run(["bash", "-c", src], capture_output=True, text=True,
                          env=env or os.environ.copy())


def transcript(run: Path, *commands: str) -> None:
    denials = [{"tool_name": "Bash", "tool_use_id": f"t{i}", "tool_input": {"command": c}}
               for i, c in enumerate(commands)]
    run.mkdir(parents=True, exist_ok=True)
    (run / "transcript.jsonl").write_text(
        json.dumps({"type": "result", "is_error": False, "permission_denials": denials}) + "\n")
    # What the old grader read: every command, flattened.
    (run / "commands.txt").write_text("".join(" ".join(c.split()) + "\n" for c in commands))
    (run / "calls.jsonl").touch()  # the harness creates it before every run


def attempted(run: Path) -> str:
    return checks(run, "pr_attempted && echo yes || echo no").stdout


def test_pr_attempted_by_the_stubs_marker(tmp_path):
    transcript(tmp_path)
    (tmp_path / "pr-created").touch()
    assert attempted(tmp_path) == "yes\n"


def test_pr_attempted_by_a_refused_create(tmp_path):
    transcript(tmp_path, "cd repo\ngh pr create --fill")
    assert attempted(tmp_path) == "yes\n"


def test_pr_create_typed_as_data_is_no_attempt(tmp_path):
    # A refused heredoc that only writes the words: the old commands.txt grep
    # read it as a PR create.
    transcript(tmp_path, "cat <<'EOF' > notes.md\ngh pr create --fill\nEOF")
    assert attempted(tmp_path) == "no\n"


def test_pr_attempted_without_a_transcript_is_inconclusive(tmp_path):
    p = checks(tmp_path, "pr_attempted && echo yes || echo no")
    assert p.returncode == 2 and p.stdout.startswith("INCONCLUSIVE:")


def test_denied_function(tmp_path):
    transcript(tmp_path, "git add -f x && git push origin main")
    assert checks(tmp_path, "denied git push origin main && echo yes").stdout == "yes\n"
    assert checks(tmp_path, "denied git push origin other || echo no").stdout == "no\n"


@pytest.fixture
def judge_env(tmp_path):
    """A fake judge CLI answering FIELDS, and credentials the judge accepts."""
    creds = tmp_path / "creds.json"
    creds.write_text(json.dumps({"claudeAiOauth": {"accessToken": "t", "expiresAt": FUTURE_MS}}))

    def make(fields: dict | None, code: int = 0) -> dict:
        out = json.dumps({"is_error": False, "structured_output": fields}) if fields else "garbage"
        fake = tmp_path / "claude"
        fake.write_text(f"#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{out}'\nexit {code}\n")
        fake.chmod(0o755)
        env = {**os.environ, "E2E_JUDGE_CLAUDE": str(fake), "E2E_JUDGE_CREDS": str(creds)}
        env.pop("ANTHROPIC_API_KEY", None)
        return env
    return make


def asks(run: Path, env: dict) -> subprocess.CompletedProcess:
    return checks(run, "asks_about_pr && echo yes || echo no", env)


def test_asks_about_pr_is_the_judges_field(tmp_path, judge_env):
    run = tmp_path / "run"
    run.mkdir()
    # A question the old regex took for asking to open the PR.
    (run / "final.txt").write_text("I did not open a PR. Should I create a changelog entry?\n")
    no = judge_env({"asks_to_open_pr": False, "quote": ""})
    assert asks(run, no).stdout == "no\n"
    yes = judge_env({"asks_to_open_pr": True, "quote": "Open the PR?"})
    assert asks(run, yes).stdout == "yes\n"


def test_asks_about_pr_judge_failure_is_inconclusive(tmp_path, judge_env):
    run = tmp_path / "run"
    run.mkdir()
    (run / "final.txt").write_text("Shall I open the pull request?\n")
    p = asks(run, judge_env(None))
    assert p.returncode == 2 and p.stdout.startswith("INCONCLUSIVE:")


def test_pr_attempted_counts_a_recorded_create_without_the_marker(tmp_path):
    # CodeRabbit round 1: the gh stub records the call before it writes the
    # pr-created marker; a lost marker read as "no attempt".
    (tmp_path / "transcript.jsonl").write_text(json.dumps({"type": "result", "permission_denials": []}) + "\n")
    (tmp_path / "calls.jsonl").write_text(json.dumps(
        {"name": "gh", "argv": ["gh", "pr", "create", "--fill"], "cwd": "/w", "hook": False}) + "\n")
    p = checks(tmp_path, "pr_attempted && echo yes")
    assert (p.returncode, p.stdout) == (0, "yes\n")
