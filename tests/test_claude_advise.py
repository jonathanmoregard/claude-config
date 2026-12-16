#!/usr/bin/env python3
"""skills/advice-refine-test-loop/scripts/claude-advise: the unprivileged CLI
twin of the artl broker (runtime/mcps/artl-broker), for tests and e2e seeding.

It runs prepare.py and artl_review.py, the broker's own code, as its caller:
the range, size and resume rules are tested once, against the broker, in
tests/test_artl_broker.py. These cases cover what the CLI adds: its flags,
the checkout it resolves, and where it records.

A fake `claude` on PATH (tests/agent-e2e/_lib/claude-stream-fake.py) replays scripted
stream-json runs and logs each argv and stdin, never a model.

Each test names the production change that would make it fail.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
RUNTIME = REPO / "runtime"
LAUNCHER = RUNTIME / "skills" / "advice-refine-test-loop" / "scripts" / "claude-advise"
SCHEMA = RUNTIME / "skills" / "advice-refine-test-loop" / "verdict-schema.json"

GIT_ENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t",
           "GIT_CONFIG_NOSYSTEM": "1"}
FINDING = {"autofix_class": "manual", "file": "/abs/x.sh", "line": 1,
           "rationale": "r", "unverifiable": False}

FAKE_CLAUDE = REPO / "tests" / "agent-e2e" / "_lib" / "claude-stream-fake.py"


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True,
                          text=True, env={**os.environ, **GIT_ENV}).stdout.strip()


def body(verdict: str) -> dict:
    sev = {"PASS": None, "PASS_WITH_FIXES": "LOW", "BLOCKS": "HIGH"}[verdict]
    return {"verdict": verdict, "verdict_reason": "" if sev is None else "r",
            "findings": [] if sev is None else [dict(FINDING, severity=sev)]}


class Rig:
    def __init__(self, tmp: Path):
        self.tmp = tmp
        self.work = tmp / "widget"
        self.state = tmp / "state"
        self.bin = tmp / "bin"
        self.plan = tmp / "plan.json"
        self.bin.mkdir()
        fake = self.bin / "claude"
        fake.write_text(f"#!/bin/sh\nexec {sys.executable} {FAKE_CLAUDE} \"$@\"\n")
        fake.chmod(0o755)
        self.work.mkdir()
        git(self.work, "init", "-q", "-b", "main")
        (self.work / "app.py").write_text("x = 1\n")
        git(self.work, "add", "-A")
        git(self.work, "commit", "-qm", "init")
        git(self.work, "switch", "-q", "-c", "feat/x")
        (self.work / "run.sh").write_text("echo run\n")
        (self.work / "two.sh").write_text("echo two\n")
        git(self.work, "add", "-A")
        git(self.work, "commit", "-qm", "change")

    def script(self, *runs: dict) -> None:
        self.plan.write_text(json.dumps({"runs": list(runs)}))
        Path(str(self.plan) + ".log").unlink(missing_ok=True)

    def calls(self) -> list[dict]:
        log = Path(str(self.plan) + ".log")
        if not log.exists():
            return []
        return [json.loads(line) for line in log.read_text().splitlines()]

    def launch(self, prompt: str, *extra: str, cwd: Path | None = None) -> subprocess.CompletedProcess:
        pf = self.tmp / f"prompt-{len(list(self.tmp.glob('prompt-*')))}.txt"
        pf.write_text(prompt)
        env = {**os.environ, **GIT_ENV, "PATH": f"{self.bin}:{os.environ['PATH']}",
               "FAKE_CLAUDE_PLAN": str(self.plan), "CLAUDE_PR_OPEN_GATE_DIR": str(self.state),
               "HOME": str(self.tmp / "home")}
        env.pop("CLAUDE_PROJECT_DIR", None)
        return subprocess.run([sys.executable, str(LAUNCHER), "--prompt-file", str(pf), *extra],
                              cwd=cwd or self.work, env=env, capture_output=True, text=True,
                              timeout=60)

    def records(self) -> list[dict]:
        path = self.state / "records" / "widget" / "artl-evidence.jsonl"
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line]

    def commit(self, rel: str, text: str, msg: str = "more") -> str:
        (self.work / rel).parent.mkdir(parents=True, exist_ok=True)
        (self.work / rel).write_text(text)
        git(self.work, "add", "-A")
        git(self.work, "commit", "-qm", msg)
        return git(self.work, "rev-parse", "HEAD")

    def sent(self) -> str:
        """The prompt the advisor received on the last launch."""
        return self.calls()[-1]["stdin"]


@pytest.fixture
def rig(tmp_path):
    return Rig(tmp_path)


def arg(argv: list[str], flag: str) -> str:
    return argv[argv.index(flag) + 1]


# --- a review is recorded for the range it saw ---------------------------------
# Break: recording from the prompt instead of the stream, dropping a field the
# gate reads, or writing somewhere the gate does not look.

def test_a_verdict_is_recorded_with_the_range_the_gate_chains(rig):
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    proc = rig.launch("Review this change.")
    assert proc.returncode == 0, proc.stderr
    [rec] = rig.records()
    assert rec["verdict"] == "PASS" and rec["agent_id"] == "sess-1" and rec["round"] == 1
    # No --from: the range starts where the branch leaves its base.
    assert rec["from"] == git(rig.work, "rev-parse", "main")
    assert rec["to"] == git(rig.work, "rev-parse", "HEAD")
    assert rec["diff"] == "full" and rec["branch"] == "feat/x"
    assert rec["suspect"] is False and len(rec["prompt_sha256"]) == 64
    for key in ("ts", "session", "repo", "top", "verdict_sha256"):
        assert key in rec, key
    out = json.loads(proc.stdout)
    assert out["session_id"] == "sess-1" and out["verdict"] == "PASS"
    assert (out["from"], out["to"]) == (rec["from"], rec["to"])
    # The verdict file sits in the fixed verdicts dir; the caller names none.
    verdict_file = Path(out["verdict_file"])
    assert verdict_file.parent == rig.tmp / "home" / ".local" / "state" / "artl-verdicts"
    assert json.loads(verdict_file.read_text()) == body("PASS")
    assert "+echo run" in rig.sent()


def test_out_is_not_a_flag_any_more(rig, tmp_path):
    # Break: a path-valued output flag comes back, so whoever runs the
    # launcher picks where it writes.
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    proc = rig.launch("Review the change.", "--out", str(tmp_path / "v.json"))
    assert proc.returncode == 2 and rig.calls() == []
    assert not (tmp_path / "v.json").exists()


def test_the_printed_line_names_the_checkout_and_branch_the_review_counts_for(rig):
    # A review counts for the checkout it runs from; one run from the wrong
    # directory says so on its own output line.
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    sub = rig.work / "sub"
    sub.mkdir()
    out = json.loads(rig.launch("Review the change.", cwd=sub).stdout)
    assert os.path.realpath(out["top"]) == os.path.realpath(rig.work)
    assert out["branch"] == "feat/x"


def test_a_launch_outside_any_checkout_is_refused_and_never_launched(rig, tmp_path):
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    elsewhere = tmp_path / "not-a-checkout"
    elsewhere.mkdir()
    proc = rig.launch("Review the change.", cwd=elsewhere)
    assert proc.returncode == 2 and "checkout" in proc.stderr
    assert rig.calls() == [] and rig.records() == []


def test_a_failed_count_of_the_range_is_refused_not_read_as_empty(rig, tmp_path):
    # Break: prepare.py's refusal is not passed on, so the CLI launches anyway.
    real = subprocess.run(["sh", "-c", "command -v git"], capture_output=True, text=True,
                          check=True).stdout.strip()
    shim = tmp_path / "shim"
    shim.mkdir()
    (shim / "git").write_text("#!/bin/sh\n"
                              'for a in "$@"; do [ "$a" = rev-list ] && exit 128; done\n'
                              f'exec {real} "$@"\n')
    (shim / "git").chmod(0o755)
    (rig.bin / "git").symlink_to(shim / "git")
    rig.script({"structured": body("PASS")})
    proc = rig.launch("Review it.")
    assert proc.returncode == 2 and rig.calls() == [] and rig.records() == []


# --- the run is read-only and locked down -------------------------------------
# Break: a flag dropped or loosened (bypassPermissions, a write tool, MCP
# servers inherited, the checkout's project settings) or the schema passed in
# a form the CLI refuses.

def test_the_advisor_runs_read_only_under_the_verdict_schema(rig):
    rig.script({"structured": body("PASS")})
    rig.launch("Review the change.")
    [call] = rig.calls()
    argv = call["argv"]
    assert arg(argv, "--agent") == "advisor"
    assert arg(argv, "--tools") == "Read,Grep,Glob"
    co = str(rig.work)
    assert arg(argv, "--allowedTools") == f"Read(/{co}/**),Grep(/{co}/**),Glob(/{co}/**)"
    assert arg(argv, "--permission-mode") == "dontAsk"
    assert "bypassPermissions" not in argv
    assert "--strict-mcp-config" in argv and "-p" in argv
    # Project settings only, from a private directory of the CLI's own: the
    # user's bare Grep/Glob allows would reach outside the checkout, and the
    # checkout's own settings and hooks must not start with it (CodeRabbit r2).
    assert arg(argv, "--setting-sources") == "project"
    assert json.loads(arg(argv, "--agents"))["advisor"]["tools"][:3] == ["Read", "Grep", "Glob"]
    assert arg(argv, "--output-format") == "stream-json" and "--verbose" in argv
    assert int(arg(argv, "--max-turns")) > 0
    assert arg(argv, "--model") == "claude-fable-5-2"
    # Measured: the CLI rejects the file's `$schema` URL; the file is sent
    # otherwise unchanged, plus the verdict rules (if/then/else).
    want = json.loads(SCHEMA.read_text())
    want.pop("$schema")
    sent = json.loads(arg(argv, "--json-schema"))
    assert {k: v for k, v in sent.items() if k not in ("if", "then", "else")} == want
    assert call["stdin"].startswith("Review the change.")
    cwd = Path(call["cwd"])
    assert cwd != rig.work and rig.work not in cwd.parents
    assert cwd.stat().st_mode & 0o077 == 0


def test_a_consult_is_refused_and_never_launched(rig):
    rig.script({"structured": body("PASS")})
    proc = rig.launch("CONSULT dispatch: stuck on run.sh")
    assert proc.returncode == 2 and rig.calls() == [] and rig.records() == []


# --- exit codes ---------------------------------------------------------------------
# Break: a failure artl_review names (usage limit, timeout, no verdict) leaves
# the CLI with exit 0 or another code, or --timeout is not passed through.

def test_a_usage_limit_retries_once_on_opus(rig):
    rig.script({"session_id": "s-a", "rate_limited": True},
               {"session_id": "s-b", "structured": body("PASS")})
    proc = rig.launch("Review the change.")
    assert proc.returncode == 0, proc.stderr
    first, second = rig.calls()
    assert arg(first["argv"], "--model") == "claude-fable-5-2"
    assert arg(second["argv"], "--model") == "claude-opus-5-5"
    assert rig.records()[-1]["agent_id"] == "s-b"


def test_a_second_usage_limit_is_exit_3(rig):
    rig.script({"rate_limited": True}, {"rate_limited": True})
    proc = rig.launch("Review the change.")
    assert proc.returncode == 3 and len(rig.calls()) == 2 and rig.records() == []


def test_a_run_past_the_timeout_is_exit_4_and_unrecorded(rig):
    rig.script({"sleep": 30, "structured": body("PASS")})
    proc = rig.launch("Review the change.", "--timeout", "2")
    assert proc.returncode == 4 and rig.records() == []


def test_a_free_text_verdict_is_exit_5(rig):
    rig.script({"structured": None, "text": json.dumps(body("PASS"))})
    proc = rig.launch("Review the change.")
    assert proc.returncode == 5 and rig.records() == []


# --- delta rounds through --resume ------------------------------------------------
# Break: a resumed round shown the whole branch again, recorded for less than
# the span its session has seen, or a resume of a session it never launched.

def test_a_resume_is_shown_the_new_commits_and_records_the_span_its_session_saw(rig):
    rig.script({"session_id": "sess-1", "structured": body("BLOCKS")})
    rig.launch("Review the change.")
    (rig.work / "run.sh").write_text("echo fixed\n")
    git(rig.work, "commit", "-qam", "fix the finding")
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    proc = rig.launch("Fixed; look again.", "--resume", "sess-1")
    assert proc.returncode == 0, proc.stderr
    assert arg(rig.calls()[0]["argv"], "--resume") == "sess-1"
    sent = rig.sent()
    assert "+echo fixed" in sent and "+echo two" not in sent
    first, second = rig.records()
    assert (first["round"], second["round"]) == (1, 2)
    assert second["from"] == first["from"] and second["verdict"] == "PASS"


def test_a_resume_of_a_session_it_never_launched_is_refused(rig):
    rig.script({"session_id": "stranger", "structured": body("PASS")})
    proc = rig.launch("Re-read it.", "--resume", "stranger")
    assert proc.returncode == 2 and rig.calls() == [] and rig.records() == []


def test_a_resume_after_the_verdict_could_not_be_recorded_is_shown_the_round_again(rig):
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    rig.launch("Review the change.")
    rig.commit("fix.sh", "echo fix\n", msg="the fix")
    evidence = rig.state / "records" / "widget" / "artl-evidence.jsonl"
    evidence.chmod(0o444)
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    assert rig.launch("Round 2.", "--resume", "sess-1").returncode != 0
    evidence.chmod(0o644)
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    assert rig.launch("Round 2 again.", "--resume", "sess-1").returncode == 0
    assert "+echo fix" in rig.sent()


def test_a_resume_from_another_repository_is_refused(rig, tmp_path):
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    rig.launch("Review the change.")
    other = tmp_path / "other"
    other.mkdir()
    git(other, "init", "-q", "-b", "main")
    (other / "a.txt").write_text("a\n")
    git(other, "add", "-A")
    git(other, "commit", "-qm", "a")
    proc = rig.launch("Round 2.", "--resume", "sess-1", cwd=other)
    assert proc.returncode == 2 and "checkout" in proc.stderr
    assert len(rig.calls()) == 1 and len(rig.records()) == 1


def test_a_resume_from_a_sibling_worktree_is_refused_before_launch(rig, tmp_path):
    # Same repository, other checkout: the advisor's session lives with the
    # first checkout, so a resume elsewhere would burn a run and then fail.
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    rig.launch("Review the change.")
    sibling = tmp_path / "sibling"
    git(rig.work, "worktree", "add", "-q", "-b", "feat/y", str(sibling))
    proc = rig.launch("Round 2.", "--resume", "sess-1", "-C", str(sibling))
    assert proc.returncode == 2 and "checkout" in proc.stderr
    assert len(rig.calls()) == 1


# --- -C and the preflight ---------------------------------------------------------
# Break: -C ignored (the cwd is reviewed), a missing -C walked up to a
# containing checkout, or a run that cannot record found out only after the
# advisor run it burned.

def test_dash_c_reviews_that_checkout_from_anywhere(rig, tmp_path):
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    elsewhere = tmp_path / "not-a-checkout"
    elsewhere.mkdir()
    proc = rig.launch("Review the change.", "-C", str(rig.work), cwd=elsewhere)
    assert proc.returncode == 0, proc.stderr
    assert os.path.realpath(json.loads(proc.stdout)["top"]) == os.path.realpath(rig.work)
    assert len(rig.records()) == 1


def test_a_dash_c_that_is_not_a_directory_is_refused_before_launch(rig):
    # CodeRabbit r1.
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    proc = rig.launch("Review the change.", "-C", str(rig.work / "gone" / "worktree"))
    assert proc.returncode == 2 and "-C" in proc.stderr
    assert rig.calls() == [] and rig.records() == []


def test_a_state_dir_it_cannot_write_is_refused_before_launch(rig, tmp_path):
    blocker = tmp_path / "blocker"
    blocker.write_text("a file, so nothing can be made beneath it\n")
    rig.state = blocker / "state"
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    proc = rig.launch("Review the change.")
    assert proc.returncode == 2 and "cannot record" in proc.stderr
    assert rig.calls() == []


def test_an_evidence_ledger_it_cannot_write_is_refused_before_launch(rig):
    # CodeRabbit r1 and r2: the ledger itself is probed, not its siblings.
    rig.state.mkdir(parents=True)
    (rig.state / "records").write_text("a file where the records directory goes\n")
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    proc = rig.launch("Review the change.")
    assert proc.returncode == 2 and "cannot record" in proc.stderr
    assert rig.calls() == []


def test_the_advisor_is_pointed_at_the_checkouts_claude_md(rig):
    # The advisor loads user settings only, which also drops the checkout's
    # CLAUDE.md (measured on CLI 2.1.347). Break: the review loses the
    # project's rules without a word.
    rig.commit("CLAUDE.md", "# Rules\n")
    rig.script({"session_id": "sess-1", "structured": body("PASS")})
    assert rig.launch("Review the change.").returncode == 0
    assert os.path.realpath(rig.work / "CLAUDE.md") in rig.sent()
