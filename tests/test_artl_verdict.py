#!/usr/bin/env python3
"""runtime/hooks/artl_verdict.py: the one checker an advisor verdict must pass
before claude-advise records it.

Each test names the production change that would make it fail.
"""
from __future__ import annotations

import copy
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "runtime" / "hooks"))
import artl_verdict  # noqa: E402

FINDING = {"severity": "HIGH", "autofix_class": "manual", "file": "/abs/a.py", "line": 3,
           "rationale": "returns early on a missing token", "unverifiable": False}
BLOCKS = {"verdict": "BLOCKS", "verdict_reason": "fails open", "findings": [FINDING]}


def _without(key):
    v = copy.deepcopy(BLOCKS)
    del v[key]
    return v


def _finding(**kw):
    v = copy.deepcopy(BLOCKS)
    v["findings"][0].update(kw)
    return v


def test_valid_verdicts_pass():
    assert artl_verdict.problems(BLOCKS) == []
    assert artl_verdict.problems({"verdict": "PASS", "verdict_reason": "", "findings": []}) == []


# Break: any one schema constraint going unenforced; the problem must say what
# to fix, since claude-advise hands it back to the advisor in its one re-ask.
@pytest.mark.parametrize("verdict,needle", [
    (_without("verdict_reason"), "verdict_reason"),
    ({**BLOCKS, "verdict": "FAIL"}, "verdict"),
    ({**BLOCKS, "notes": "x"}, "notes"),
    (_finding(severity="critical"), "severity"),
    (_finding(line="3"), "line"),
    (_finding(line=-1), "line"),
    (_finding(line=True), "line"),
    (_finding(unverifiable="no"), "unverifiable"),
    (_finding(rationale="x" * 241), "rationale"),
    (_finding(extra=1), "extra"),
    ({"verdict": "PASS", "verdict_reason": "", "findings": [FINDING]}, "PASS"),
    ({"verdict": "BLOCKS", "verdict_reason": "x", "findings": []}, "BLOCKS"),
    ({**BLOCKS, "verdict": "PASS_WITH_FIXES"}, "PASS_WITH_FIXES"),
    ({"verdict": "BLOCKS", "verdict_reason": "x",
      "findings": [dict(FINDING, severity="LOW")]}, "BLOCKS"),
    ("PASS", "object"),
])
def test_invalid_verdict_is_rejected_with_the_reason(verdict, needle):
    found = artl_verdict.problems(verdict)
    assert found and needle in "; ".join(found)


# Break: a schema keyword the hand validator does not know passes silently.
def test_unknown_schema_keyword_fails_loudly():
    with pytest.raises(ValueError):
        artl_verdict.schema_problems({"x": 1}, {"type": "object", "patternProperties": {}})
