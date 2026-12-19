"""Regression from the 2026-09-14 close-out review for the Claude-side hooks
(advice-refine-test-loop, finding F5), reproduced before the fix. (F1 covered
the ai-router agent gate, since deleted.)

  F5  `parse_until` accepted any 10/13-digit run as an epoch: a request id in
      the error text parked Claude until 2029. Reset times further out than a
      week are now ignored in favour of the default TTL.

Run: nix shell nixpkgs#python3Packages.pytest -c pytest -q tests/test_ai_router_hooks_review.py
"""
from __future__ import annotations

import json
import time

from test_ai_router_hooks import base_env, rejected_path, run_stop_failure, stop_payload


# ── F5 ─────────────────────────────────────────────────────────────────────


def _until(tmp_path):
    return json.loads(rejected_path(tmp_path).read_text(encoding="utf-8"))["until"]


def test_stop_failure_ignores_request_id_that_looks_like_an_epoch(tmp_path):
    env = base_env(tmp_path)
    now = int(time.time())
    proc = run_stop_failure(stop_payload("You've hit your limit (request id req_1889375859123x)"), env)
    assert proc.returncode == 0 and proc.stdout == ""
    assert now + 3000 <= _until(tmp_path) <= now + 3700, "must fall back to the default TTL, not 2029"


def test_stop_failure_ignores_far_future_iso_and_relative_times(tmp_path):
    env = base_env(tmp_path)
    now = int(time.time())
    proc = run_stop_failure(stop_payload("You've hit your limit; resets at 2031-01-01T00:00:00Z"), env)
    assert proc.returncode == 0
    assert now + 3000 <= _until(tmp_path) <= now + 3700
    proc = run_stop_failure(stop_payload("You've hit your limit; resets in 400h"), env)
    assert proc.returncode == 0
    assert now + 3000 <= _until(tmp_path) <= now + 3700


def test_stop_failure_still_accepts_a_plausible_epoch(tmp_path):
    env = base_env(tmp_path)
    until = int(time.time()) + 5 * 86400
    proc = run_stop_failure(stop_payload(f"You've hit your limit; resets at {until}"), env)
    assert proc.returncode == 0
    assert _until(tmp_path) == until
