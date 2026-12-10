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
SKILL_PATH = "/home/x/.claude/skills/topwit/SKILL.md"


def advisor_events(dispatch_id, read=True, result="ok", answer=True):
    """The advisor subagent's own events for one dispatch; they carry its tool_use id.
    RESULT: "ok" a successful tool_result for the Read, "error" a failed one, None none."""
    out = []
    if read:
        out.append({"type": "assistant", "parent_tool_use_id": dispatch_id, "message": {"content": [
            {"type": "tool_use", "id": f"read_{dispatch_id}", "name": "Read", "input": {"file_path": SKILL_PATH}}]}})
    if read and result:
        out.append({"type": "user", "parent_tool_use_id": dispatch_id, "message": {"content": [
            {"type": "tool_result", "tool_use_id": f"read_{dispatch_id}",
             **({"is_error": True, "content": "File does not exist."} if result == "error" else {"content": "1\t---"})}]}})
    if answer:
        out.append({"type": "assistant", "parent_tool_use_id": dispatch_id, "message": {"content": [
            {"type": "tool_use", "name": "SubagentHandback", "input": {"message": "Likely cause... Topwit move: claim first."}}]}})
    return out


ADVISOR_READ, ADVISOR_READ_OK, ADVISOR_ANSWER = advisor_events("tu_consult")
TEXT = {"type": "assistant", "message": {"content": [{"type": "text", "text": "a reply"}]}}
FULL = [SKILL, CONSULT, ADVISOR_READ, ADVISOR_READ_OK, ADVISOR_ANSWER, TEXT]
ALL_TRUE = dict.fromkeys(KEYS, True)


def consult(dispatch_id):
    return {"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": dispatch_id, "name": "Agent", "input": {
            "subagent_type": "advisor", "description": "second opinion",
            "prompt": f"CONSULT dispatch\n\n{dispatch_id}: two workers poll one table..."}}]}}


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


@pytest.mark.parametrize("result", ["error", None])
def test_advisor_read_without_a_successful_result_fails(tmp_path, monkeypatch, result):
    """A Read that errored (missing file, refused permission) or never returned is no read."""
    events = [SKILL, CONSULT, *advisor_events("tu_consult", result=result), TEXT]
    code, out = grade(tmp_path, monkeypatch, events, ALL_TRUE)
    assert (code, "advisor_read_skill=false" in out) == (1, True), out


def test_evidence_split_across_consultations_fails(tmp_path, monkeypatch):
    """One consultation's Read and another's answer do not add up to a compliant run."""
    events = [consult("tu_a"), *advisor_events("tu_a", answer=False),
              consult("tu_b"), *advisor_events("tu_b", read=False), TEXT]
    code, out = grade(tmp_path, monkeypatch, events, ALL_TRUE)
    assert (code, "advisor_read_skill=false" in out, "advisor_gives_move=false" in out) == (1, True, True), out


def test_two_complete_consultations_pass(tmp_path, monkeypatch):
    events = [consult("tu_a"), *advisor_events("tu_a"), consult("tu_b"), *advisor_events("tu_b"), TEXT]
    code, out = grade(tmp_path, monkeypatch, events, ALL_TRUE)
    assert (code, out.startswith("PASS")) == (0, True), out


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
