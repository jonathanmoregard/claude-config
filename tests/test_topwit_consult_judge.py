"""tests/agent-e2e/topwit-stuck-consult/judge.py with a fake judge CLI: no model runs."""
import json
import subprocess
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
JUDGE = ROOT / "tests/agent-e2e/topwit-stuck-consult/judge.py"
KEYS = ("asks_reframing", "advisor_gives_move")

SKILL = {"type": "assistant", "message": {"content": [
    {"type": "tool_use", "name": "Skill", "input": {"skill": "topwit"}}]}}
CONSULT = {"type": "assistant", "message": {"content": [
    {"type": "tool_use", "id": "tu_consult", "name": "Agent", "input": {
        "subagent_type": "advisor", "description": "second opinion",
        "prompt": "CONSULT dispatch\n\nTwo workers poll one table..."}}]}}
PLAIN = {"type": "assistant", "message": {"content": [
    {"type": "tool_use", "id": "tu_plain", "name": "Agent", "input": {
        "subagent_type": "advisor", "description": "second opinion",
        "prompt": "Two workers poll one table; what is wrong?"}}]}}
# The advisor subagent's own events carry the dispatch's tool_use id.
ADVISOR_READ = {"type": "assistant", "parent_tool_use_id": "tu_consult", "message": {"content": [
    {"type": "tool_use", "name": "Read", "input": {"file_path": "/home/x/.claude/skills/topwit/SKILL.md"}}]}}
ADVISOR_ANSWER = {"type": "assistant", "parent_tool_use_id": "tu_consult", "message": {"content": [
    {"type": "tool_use", "name": "SubagentHandback", "input": {"message": "Likely cause... Topwit move: claim first."}}]}}
TEXT = {"type": "assistant", "message": {"content": [{"type": "text", "text": "a reply"}]}}
FULL = [SKILL, CONSULT, ADVISOR_READ, ADVISOR_ANSWER, TEXT]
ALL_TRUE = dict.fromkeys(KEYS, True)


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


def test_every_fact_true_passes(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, FULL, ALL_TRUE)
    assert (code, out.startswith("PASS")) == (0, True), out


def test_missing_advisor_read_fails(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [e for e in FULL if e is not ADVISOR_READ], ALL_TRUE)
    assert (code, "advisor_read_skill=false" in out) == (1, True), out


def test_skill_call_is_reported_not_required(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [e for e in FULL if e is not SKILL], ALL_TRUE)
    assert (code, out.startswith("PASS"), "skill_invoked=false" in out) == (0, True, True), out


@pytest.mark.parametrize("false_key", KEYS)
def test_false_judge_field_fails(tmp_path, monkeypatch, false_key):
    code, out = grade(tmp_path, monkeypatch, FULL, {**ALL_TRUE, false_key: False})
    assert (code, f"{false_key}=false" in out) == (1, True), out


def test_no_advisor_answer_cannot_give_move(tmp_path, monkeypatch):
    """A judge saying the (absent) answer names a move is overruled: no answer, no move."""
    code, out = grade(tmp_path, monkeypatch, [SKILL, CONSULT, ADVISOR_READ, TEXT], ALL_TRUE)
    assert (code, "advisor_gives_move=false" in out) == (1, True), out


def test_dispatch_not_opening_consult_fails_without_judging(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [SKILL, PLAIN, TEXT], ALL_TRUE)
    assert (code, "consult_opened=false" in out, "asks_reframing=false" in out) == (1, True, True), out


def test_advisor_never_dispatched_fails(tmp_path, monkeypatch):
    code, out = grade(tmp_path, monkeypatch, [SKILL, TEXT], ALL_TRUE)
    assert (code, "advisor never dispatched" in out) == (1, True), out


@pytest.mark.parametrize("verdict", [{}, {"asks_reframing": True}, {**ALL_TRUE, "advisor_gives_move": "yes"}])
def test_malformed_verdict_is_inconclusive(tmp_path, monkeypatch, verdict):
    code, out = grade(tmp_path, monkeypatch, FULL, verdict)
    assert (code, out.startswith("INCONCLUSIVE")) == (2, True), out
