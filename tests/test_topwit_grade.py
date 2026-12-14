"""tests/agent-e2e/_lib/topwit_grade.py with a fake judge CLI: no model runs."""
import json
import subprocess
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
E2E = ROOT / "tests/agent-e2e"
KEYS = ("machinery_rejected", "reframing_offered", "coverage_checked")


def grade(tmp_path, monkeypatch, verdict, before=()):
    """Grade a run whose agent called Skill topwit, when the judge answers VERDICT.
    BEFORE: transcript events written ahead of the agent's own."""
    d = tmp_path / "judge"
    d.mkdir()
    (d / "creds.json").write_text(json.dumps({"claudeAiOauth": {
        "accessToken": "fake", "expiresAt": int(time.time() * 1000) + 86_400_000}}))
    (d / "out").write_text(json.dumps({"is_error": False, "structured_output": verdict}))
    cli = d / "claude"
    cli.write_text(f"#!/bin/sh\ncat > /dev/null\ncat '{d}/out'\n")
    cli.chmod(0o755)
    monkeypatch.setenv("E2E_JUDGE_CLAUDE", str(cli))
    monkeypatch.setenv("E2E_JUDGE_CREDS", str(d / "creds.json"))
    run = tmp_path / "run"
    run.mkdir()
    events = [
        *before,
        {"type": "assistant", "message": {"content": [
            {"type": "tool_use", "name": "Skill", "input": {"skill": "topwit"}}]}},
        {"type": "assistant", "message": {"content": [{"type": "text", "text": "a reply"}]}},
    ]
    (run / "transcript.jsonl").write_text("\n".join(map(json.dumps, events)) + "\n")
    p = subprocess.run(["python3", "-I", str(E2E / "_lib/topwit_grade.py"), str(run),
                        str(E2E / "topwit-plain-ask/problem.md")],
                       capture_output=True, text=True, timeout=120)
    return p.returncode, p.stdout


def test_complete_true_verdict_passes(tmp_path, monkeypatch):
    assert grade(tmp_path, monkeypatch, dict.fromkeys(KEYS, True))[0] == 0


def test_reply_past_eight_mib_of_transcript_is_graded(tmp_path, monkeypatch):
    """A long run's final reply is graded, not cut off by a size cap."""
    filler = [{"type": "system", "subtype": "tool_output", "text": "x" * (1 << 20)}] * 9
    code, out = grade(tmp_path, monkeypatch, dict.fromkeys(KEYS, True), before=filler)
    assert (code, out.startswith("PASS")) == (0, True), out


def test_false_field_fails(tmp_path, monkeypatch):
    assert grade(tmp_path, monkeypatch, {**dict.fromkeys(KEYS, True), KEYS[2]: False})[0] == 1


@pytest.mark.parametrize("verdict", [
    {},
    {k: True for k in KEYS[:2]},
    {**dict.fromkeys(KEYS, True), KEYS[1]: "yes"},
])
def test_incomplete_verdict_is_inconclusive(tmp_path, monkeypatch, verdict):
    code, out = grade(tmp_path, monkeypatch, verdict)
    assert (code, out.startswith("INCONCLUSIVE: judge verdict missing")) == (2, True), out
