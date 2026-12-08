"""The skill-listing grader (agent-e2e/_lib/listed_skills.py), on synthetic sessions.

Each case names the grader bug it catches.
"""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

GRADER = Path(__file__).resolve().parent / "agent-e2e" / "_lib" / "listed_skills.py"


def session(home: Path, *listings: str) -> None:
    d = home / ".claude" / "projects" / "-work"
    d.mkdir(parents=True)
    lines = [{"type": "user", "message": {"content": "hi"}}]
    lines += [{"attachment": {"type": "skill_listing", "content": c}} for c in listings]
    (d / "s.jsonl").write_text("\n".join(json.dumps(x) for x in lines) + "\n")


def grade(home: Path, mode: str, *names: str) -> tuple[int, str]:
    p = subprocess.run([sys.executable, "-I", str(GRADER), str(home), mode, *names],
                       capture_output=True, text=True)
    return p.returncode, p.stdout


def test_name_only_entries_count_as_listed(tmp_path):
    # A grader matching only `- name: desc` would call a name-only skill hidden.
    session(tmp_path, "- seo\n- gha-debug: Use when CI fails.")
    assert grade(tmp_path, "--expect-hidden", "seo")[0] == 1


def test_a_later_delta_listing_counts(tmp_path):
    # Conditional skills arrive in a later attachment; reading only the first misses them.
    session(tmp_path, "- gha-debug: Use when CI fails.", "- ui-ux-review: Use when reviewing screens.")
    assert grade(tmp_path, "--expect-listed", "ui-ux-review")[0] == 0


def test_prefix_of_another_name_is_not_a_listing(tmp_path):
    # `- seo-audit` must not count as `seo`.
    session(tmp_path, "- seo-audit: Use when auditing.")
    assert grade(tmp_path, "--expect-hidden", "seo")[0] == 0


def test_missing_one_name_fails_expect_listed(tmp_path):
    session(tmp_path, "- seo\n- ui-ux-review: x")
    code, out = grade(tmp_path, "--expect-listed", "seo", "ui-ux-review", "naive-ui-review")
    assert code == 1 and "naive-ui-review" in out


def test_no_session_is_inconclusive(tmp_path):
    # An empty HOME must not pass --expect-hidden by default.
    assert grade(tmp_path, "--expect-hidden", "seo")[0] == 2


def test_missing_control_is_inconclusive(tmp_path):
    # Vendor skills absent because the submodules were not staged must not read as "hidden".
    session(tmp_path, "- gha-debug: Use when CI fails.")
    assert grade(tmp_path, "--expect-hidden", "seo", "--control", "deep-research")[0] == 2


def test_present_control_lets_the_verdict_through(tmp_path):
    session(tmp_path, "- deep-research\n- gha-debug: x")
    assert grade(tmp_path, "--expect-hidden", "seo", "--control", "deep-research")[0] == 0


def test_no_listing_attachment_is_inconclusive(tmp_path):
    session(tmp_path)
    assert grade(tmp_path, "--expect-hidden", "seo")[0] == 2
