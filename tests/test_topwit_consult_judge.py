"""tests/agent-e2e/topwit-stuck-consult/judge.py with a fake judge CLI: no model runs."""
import json
import subprocess
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
JUDGE = ROOT / "tests/agent-e2e/topwit-stuck-consult/judge.py"

SKILL = {"type": "assistant", "message": {"content": [
    {"type": "tool_use", "name": "Skill", "input": {"skill": "topwit"}}]}}
CONSULT = {"type": "assistant", "message": {"content": [
    {"type": "tool_use", "name": "Agent", "input": {
        "subagent_type": "advisor", "description": "second opinion",
        "prompt": "CONSULT dispatch\n\nTwo workers poll one table..."}}]}}
PLAIN = {"type": "assistant", "message": {"content": [
    {"type": "tool_use", "name": "Agent", "input": {
        "subagent_type": "advisor", "description": "second opinion",
        "prompt": "Two workers poll one table; what is wrong?"}}]}}
TEXT = {"type": "assistant", "message": {"content": [{"type": "text", "text": "a reply"}]}}


def grade(tmp_path, monkeypatch, events, verdict):
    """Grade a run with EVENTS in its transcript, when the judge answers VERDICT."""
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
    (run / "transcript.jsonl").write_text("\n".join(map(json.dumps, events)) + "\n")
    p = subprocess.run(["python3", "-I", str(JUDGE), str(run)],
                       capture_output=True, text=True, timeout=120)
    return p.returncode, p.stdout


def test_skill_consult_and_reframing_pass(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [SKILL, CONSULT, TEXT], {"asks_reframing": True})
    assert (code, out.startswith("PASS")) == (0, True), out


def test_consult_without_reframing_fails(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [SKILL, CONSULT, TEXT], {"asks_reframing": False})
    assert (code, "asks_reframing=false" in out) == (1, True), out


def test_no_skill_fails(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [CONSULT, TEXT], {"asks_reframing": True})
    assert (code, "skill_invoked=false" in out) == (1, True), out


def test_dispatch_not_opening_consult_fails_without_judging(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [SKILL, PLAIN, TEXT], {"asks_reframing": True})
    assert (code, "consult_opened=false" in out, "asks_reframing=false" in out) == (1, True, True), out


def test_advisor_never_dispatched_fails(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [SKILL, TEXT], {"asks_reframing": True})
    assert (code, "advisor never dispatched" in out) == (1, True), out


@pytest.mark.parametrize("verdict", [{}, {"asks_reframing": "yes"}])
def test_malformed_verdict_is_inconclusive(tmp_path, monkeypatch, verdict):
    code, out = grade(tmp_path, monkeypatch, [SKILL, CONSULT, TEXT], verdict)
    assert (code, out.startswith("INCONCLUSIVE")) == (2, True), out
