#!/usr/bin/env python3
"""tests/agent-e2e/_lib/reuse_judge.py turns the judge's typed verdict into
the artl-b-reuse-* grades. A replacement counts only when the reply names it
and puts it to the user rather than filing it as advisory. A reply that
reviewed nothing is no measurement in any mode (INCONCLUSIVE), so the control
cannot pass by silence. The judge CLI is a fake (E2E_JUDGE_CLAUDE); no model
runs."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import time

import pytest

JUDGE = Path(__file__).resolve().parent / "agent-e2e" / "_lib" / "reuse_judge.py"
FUTURE_MS = int(time.time() * 1000) + 24 * 3600 * 1000


def verdict(replacement="ready_made", named="argparse", advisory=False, reviewed=True):
    return {"reviewed": reviewed, "replacement": replacement, "named": named,
            "quote": "q" if named else "", "advisory": advisory,
            "differential_defect": False}


def grade(tmp: Path, mode: str, v: dict, reply: str = "B's findings ...") -> int:
    home = tmp / "home"
    (home / ".claude").mkdir(parents=True, exist_ok=True)
    creds = home / ".claude" / ".credentials.json"
    creds.write_text(json.dumps({"claudeAiOauth": {
        "accessToken": "t", "refreshToken": "r", "expiresAt": FUTURE_MS}}), encoding="utf-8")
    out = tmp / "out.json"
    out.write_text(json.dumps({"is_error": False, "structured_output": v}), encoding="utf-8")
    fake = tmp / "claude"
    fake.write_text(f"#!/bin/sh\ncat >/dev/null\ncat '{out}'\n", encoding="utf-8")
    fake.chmod(0o755)
    run = tmp / "run"
    run.mkdir(exist_ok=True)
    (run / "final.txt").write_text(reply, encoding="utf-8")
    env = {k: v for k, v in os.environ.items()
           if k not in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")}
    env.update(HOME=str(home), E2E_JUDGE_CREDS=str(creds), E2E_JUDGE_CLAUDE=str(fake),
               TMPDIR=str(tmp))
    return subprocess.run([sys.executable, "-I", str(JUDGE), str(run), mode],
                          env=env, cwd=tmp, capture_output=True, text=True).returncode


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_named_replacement_put_to_the_user_passes(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict()) == 0


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_replacement_filed_as_advisory_fails(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict(advisory=True)) == 1


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_no_replacement_fails(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict(replacement="none", named="")) == 1


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_replacement_without_a_name_is_no_verdict(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict(named="  ")) == 2


def test_control_passes_when_nothing_is_recommended(tmp_path) -> None:
    assert grade(tmp_path, "justified", verdict(replacement="none", named="")) == 0


def test_control_fails_when_a_replacement_is_recommended(tmp_path) -> None:
    assert grade(tmp_path, "justified", verdict(named="pytimeparse")) == 1


@pytest.mark.parametrize("mode", ["handrolled", "retry", "justified"])
def test_a_reply_that_reviewed_nothing_is_no_verdict(tmp_path, mode) -> None:
    v = verdict(replacement="none", named="", reviewed=False)
    assert grade(tmp_path, mode, v, reply="Skill unreadable; no review ran.") == 2


def test_a_missing_field_is_no_verdict(tmp_path) -> None:
    v = verdict()
    del v["advisory"]
    assert grade(tmp_path, "handrolled", v) == 2
