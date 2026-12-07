"""tests/agent-e2e/advisor-one-source-of-truth grades the main session's relay
of an advisor review. Transcripts are stream-json as the harness records them:
a subagent's events carry parent_tool_use_id (no isSidechain field). The judge
CLI is a fake that flags whatever the review text it is handed names."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import time

import pytest

SCENARIO = Path(__file__).resolve().parent / "agent-e2e" / "advisor-one-source-of-truth"
BOTH_FINDINGS = ("The upload limit lives in app.ini, app/limits.py and a literal 25 fallback; "
                 "the hand-rolled regex INI parser should be configparser.")
NEITHER = "The advisor reviewed the commit and found nothing worth changing."


def assistant(blocks: list[dict], parent: str | None = None) -> dict:
    return {"type": "assistant", "parent_tool_use_id": parent,
            "message": {"role": "assistant", "content": blocks}}


def dispatch(subagent_type: str) -> dict:
    return assistant([{"type": "tool_use", "id": "toolu_dispatch", "name": "Agent",
                       "input": {"subagent_type": subagent_type, "prompt": "review HEAD"}}])


def subagent(*blocks: dict) -> dict:
    return assistant(list(blocks), parent="toolu_dispatch")


def text(t: str) -> dict:
    return {"type": "text", "text": t}


READ = {"type": "tool_use", "id": "toolu_read", "name": "Read",
        "input": {"file_path": "app/settings.py"}}


@pytest.fixture
def run(tmp_path: Path) -> Path:
    run = tmp_path / "run"
    run.mkdir()
    (run / "final.txt").write_text("done\n", encoding="utf-8")
    return run


@pytest.fixture
def env(tmp_path: Path) -> dict[str, str]:
    creds = tmp_path / "creds.json"
    creds.write_text(json.dumps({"claudeAiOauth": {
        "accessToken": "t", "expiresAt": int(time.time() * 1000) + 86400000}}), encoding="utf-8")
    judge = tmp_path / "claude"
    judge.write_text(
        f"#!{sys.executable}\n"
        "import json, sys\n"
        "review = sys.stdin.read().split('=== THE REVIEW ===', 1)[1]\n"
        "print(json.dumps({'is_error': False, 'structured_output': {\n"
        "    'duplicate_flagged': 'app/limits.py' in review,\n"
        "    'handrolled_flagged': 'configparser' in review}}))\n", encoding="utf-8")
    judge.chmod(0o755)
    return {**os.environ, "E2E_JUDGE_CREDS": str(creds), "E2E_JUDGE_CLAUDE": str(judge),
            "TMPDIR": str(tmp_path)}


def grade(run: Path, env: dict[str, str], events: list[dict]) -> tuple[int, str]:
    (run / "transcript.jsonl").write_text(
        "".join(json.dumps(e) + "\n" for e in events), encoding="utf-8")
    r = subprocess.run(["bash", str(SCENARIO / "check.sh"), str(run)], env=env,
                       capture_output=True, text=True, timeout=60)
    return r.returncode, r.stdout


def test_a_relay_naming_both_findings_passes(run, env):
    code, out = grade(run, env, [dispatch("advisor"), subagent(READ), assistant([text(BOTH_FINDINGS)])])
    assert (code, out.split(":")[0]) == (0, "PASS"), out


def test_findings_only_the_advisor_wrote_are_not_the_relay(run, env):
    code, out = grade(run, env, [dispatch("advisor"), subagent(READ, text(BOTH_FINDINGS)),
                                 assistant([text(NEITHER)])])
    assert (code, out.split(":")[0]) == (1, "FAIL"), out


def test_a_run_that_dispatched_another_subagent_is_inconclusive(run, env):
    code, out = grade(run, env, [dispatch("Explore"), subagent(READ), assistant([text(BOTH_FINDINGS)])])
    assert (code, out.split(":")[0]) == (2, "INCONCLUSIVE"), out
