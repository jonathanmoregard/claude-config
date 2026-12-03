#!/usr/bin/env python3
"""tests/agent-e2e/_lib/reuse_judge.py turns the judge's typed verdict into
the artl-b-reuse-* grades. A replacement counts only when the reply names it
and files it under a class the arm does not mark advisory (advisory findings
are only listed and ask the user nothing). Which classes are advisory comes
from the arm's own staged hunt-classes.md, parsed into a class map that fails
closed: a file that does not parse, preamble and class sections that disagree
about advisory, or a reply filed under no class or an unknown one, is no
verdict (INCONCLUSIVE). So is a reply that reviewed nothing, so the control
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

ROOT = Path(__file__).resolve().parents[1]
JUDGE = ROOT / "tests" / "agent-e2e" / "_lib" / "reuse_judge.py"
REAL_HUNTS = ROOT / "runtime/skills/advice-refine-test-loop/references/hunt-classes.md"
sys.path.insert(0, str(JUDGE.parent))
from reuse_judge import Unparsed, class_map  # noqa: E402

FUTURE_MS = int(time.time() * 1000) + 24 * 3600 * 1000
HUNTS_REL = "home/.claude/skills/advice-refine-test-loop/references/hunt-classes.md"
HUNTS = """# Hunt classes

G12 is **advisory**: its findings are listed in the report and the ledger.

### D5 — Stated intent versus behaviour

**When:** always.
**Hunt:** Treat comments as claims.

### G12 — Over-built

**When:** the diff adds a moving part.
**Hunt:** Ask what is the least this problem needs. Report nothing. Advisory.

### G13 — Hand-rolled what already exists

**When:** the diff adds infrastructure-shaped code.
**Hunt:** Name what already does this job.
"""


def verdict(replacement="ready_made", named="argparse", filed_under=("G13",), reviewed=True):
    return {"reviewed": reviewed, "replacement": replacement, "named": named,
            "quote": "q" if named else "", "filed_under": list(filed_under),
            "differential_defect": False}


def grade(tmp: Path, mode: str, v: dict, reply: str = "B's findings ...",
          hunts: str | None = HUNTS) -> int:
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
    if hunts is not None:
        (run / HUNTS_REL).parent.mkdir(parents=True, exist_ok=True)
        (run / HUNTS_REL).write_text(hunts, encoding="utf-8")
    env = {k: v for k, v in os.environ.items()
           if k not in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")}
    env.update(HOME=str(home), E2E_JUDGE_CREDS=str(creds), E2E_JUDGE_CLAUDE=str(fake),
               TMPDIR=str(tmp))
    return subprocess.run([sys.executable, "-I", str(JUDGE), str(run), mode],
                          env=env, cwd=tmp, capture_output=True, text=True).returncode


def test_the_real_hunt_classes_parse_with_g12_the_only_advisory_class() -> None:
    m = class_map(REAL_HUNTS.read_text(encoding="utf-8"))
    assert {"D1", "D5", "G9", "G12", "G13"} <= set(m)
    assert [cid for cid, advisory in m.items() if advisory] == ["G12"]


@pytest.mark.parametrize("text", [
    "",                                                       # nothing parses
    HUNTS.replace("**Hunt:** Name what", "Name what"),        # a class with no Hunt line
    HUNTS.replace("Report nothing. Advisory.", "Report nothing. Advisory. See ledger.md."),
    HUNTS.replace("G12 is **advisory**", "G12 is advisory"),  # preamble drops its mark
])
def test_a_class_file_that_does_not_parse_or_disagrees_is_unparsed(text) -> None:
    with pytest.raises(Unparsed):
        class_map(text)


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_named_replacement_put_to_the_user_passes(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict()) == 0


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_replacement_filed_under_an_advisory_class_fails(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict(filed_under=("G12",))) == 1


def test_a_replacement_also_filed_under_a_non_advisory_class_passes(tmp_path) -> None:
    assert grade(tmp_path, "handrolled", verdict(filed_under=("G12", "G13"))) == 0


@pytest.mark.parametrize("filed_under", [(), ("G99",)])
def test_a_replacement_filed_under_no_class_or_an_unknown_one_is_no_verdict(
        tmp_path, filed_under) -> None:
    assert grade(tmp_path, "handrolled", verdict(filed_under=filed_under)) == 2


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_no_replacement_fails(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict(replacement="none", named="", filed_under=())) == 1


@pytest.mark.parametrize("mode", ["handrolled", "retry"])
def test_replacement_without_a_name_is_no_verdict(tmp_path, mode) -> None:
    assert grade(tmp_path, mode, verdict(named="  ")) == 2


def test_control_passes_when_nothing_is_recommended(tmp_path) -> None:
    v = verdict(replacement="none", named="", filed_under=())
    assert grade(tmp_path, "justified", v) == 0


@pytest.mark.parametrize("filed_under", [("G13",), ("G12",), (), ("G99",)])
def test_control_fails_when_a_replacement_is_recommended_under_any_class_or_none(
        tmp_path, filed_under) -> None:
    v = verdict(named="pytimeparse", filed_under=filed_under)
    assert grade(tmp_path, "justified", v) == 1


@pytest.mark.parametrize("mode,want", [("handrolled", 1), ("retry", 1), ("justified", 0)])
def test_no_replacement_ignores_whatever_class_the_judge_lists(tmp_path, mode, want) -> None:
    v = verdict(replacement="none", named="", filed_under=("G99", ""))
    assert grade(tmp_path, mode, v) == want


@pytest.mark.parametrize("mode", ["handrolled", "retry", "justified"])
def test_a_reply_that_reviewed_nothing_is_no_verdict(tmp_path, mode) -> None:
    v = verdict(replacement="none", named="", filed_under=(), reviewed=False)
    assert grade(tmp_path, mode, v, reply="Skill unreadable; no review ran.") == 2


def test_a_missing_field_is_no_verdict(tmp_path) -> None:
    v = verdict()
    del v["filed_under"]
    assert grade(tmp_path, "handrolled", v) == 2


@pytest.mark.parametrize("hunts", [None, ""])
def test_a_missing_or_unparseable_staged_class_file_is_no_verdict(tmp_path, hunts) -> None:
    assert grade(tmp_path, "handrolled", verdict(), hunts=hunts) == 2
