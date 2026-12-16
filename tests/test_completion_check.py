"""hooks/completion-check.py: each prompt tells the agent which delivery gaps it left.

Real temp git repos (origin = a local bare repo behind a github.com URL via
insteadOf), fixture transcripts, a stub `gh` first on PATH, a throwaway HOME.
No network.
"""
from __future__ import annotations

import importlib.util
import json
import time
import os
import pathlib
import shutil
import subprocess
import sys

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
HOOK = ROOT / "runtime/hooks/completion-check.py"
NWO = "acme/widget"
URL = f"https://github.com/{NWO}.git"
GENV = {"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
        "GIT_COMMITTER_EMAIL": "t@t", "GIT_CONFIG_GLOBAL": "/dev/null"}

STUB = r"""#!/usr/bin/env python3
import json, pathlib, sys
here = pathlib.Path(__file__).parent
cfg = json.loads((here / "gh.json").read_text())
a = sys.argv[1:]
with open(here / "gh.log", "a") as f:
    f.write(" ".join(a) + "\n")
if cfg.get("fail"):
    print("HTTP 401: Bad credentials", file=sys.stderr); sys.exit(1)
def opt(n):
    return a[a.index(n) + 1] if n in a else None
if a[:2] == ["pr", "list"]:
    if cfg.get("prlist_sleep"):
        import time; time.sleep(cfg["prlist_sleep"])
    print(json.dumps(cfg.get("prs", {}).get(opt("--head"), [])))
elif a[:2] == ["api", "graphql"]:
    if cfg.get("graphql_fail"):
        print("HTTP 502: Bad Gateway", file=sys.stderr); sys.exit(1)
    if cfg.get("graphql_sleep"):
        import time; time.sleep(cfg["graphql_sleep"])
    out = cfg.get("graphql", {"data": {"repository": {
        "pullRequest": {"headRefOid": "h1", "reviews": {"nodes": []}, "reviewThreads": {"nodes": []}},
        "pullRequests": {"nodes": []}}}})
    if "comment_log" in cfg:
        # The PR's comments, oldest first, served through each windowed
        # connection the query asks for, as GitHub does.
        import re
        query = next(v[6:] for v in a if v.startswith("query="))
        this = out["data"]["repository"]["pullRequest"]
        for alias, end, n in re.findall(r"(?:(\w+):)?comments\((first|last):(\d+)\)\{nodes\{body", query):
            log = cfg["comment_log"]
            this[alias or "comments"] = {"nodes": log[:int(n)] if end == "first" else log[-int(n):]}
    print(json.dumps(out))
elif a[:2] == ["repo", "view"]:
    print(json.dumps({"visibility": cfg.get("visibility", "PUBLIC"),
                      "defaultBranchRef": {"name": "main"}}))
else:
    sys.exit(2)
"""


def load_module():
    spec = importlib.util.spec_from_file_location("completion_check", HOOK)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def sh(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True,
                          text=True, env={**os.environ, **GENV}).stdout.strip()


class World:
    def __init__(self, tmp: pathlib.Path):
        self.tmp = tmp
        self.home = tmp / "home"
        self.home.mkdir()
        self.bin = tmp / "bin"
        self.bin.mkdir()
        (self.bin / "gh").write_text(STUB)
        (self.bin / "gh").chmod(0o755)
        self.gh()
        self.entries: list[dict] = []
        self.transcript = tmp / "proj" / "sess-1.jsonl"
        self.transcript.parent.mkdir()

    def gh(self, **cfg):
        (self.bin / "gh.json").write_text(json.dumps(cfg))

    def gh_calls(self):
        log = self.bin / "gh.log"
        return log.read_text().splitlines() if log.exists() else []

    def repo(self, name="widget", origin=True, under=None) -> pathlib.Path:
        work = (under or self.tmp) / name
        subprocess.run(["git", "init", "-q", "-b", "main", str(work)], check=True)
        sh(work, "commit", "-q", "--allow-empty", "-m", "init")
        if origin:
            bare = self.tmp / f"{name}-origin.git"
            subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
            sh(work, "config", f"url.{bare}.insteadOf", URL)
            sh(work, "remote", "add", "origin", URL)
            sh(work, "push", "-q", "-u", "origin", "main")
            sh(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        return work

    def feature(self, work, branch="feat/x", push=True):
        sh(work, "switch", "-q", "-c", branch)
        (work / "f.txt").write_text("x\n")
        sh(work, "add", "f.txt")
        sh(work, "commit", "-q", "-m", "work")
        if push:
            sh(work, "push", "-q", "-u", "origin", branch)

    def tool(self, name, inp, cwd, transcript=None, ok=True, output="", result=True):
        """Append a tool_use and (unless result=False) its tool_result, as Claude Code does."""
        self.n = getattr(self, "n", 0) + 1
        tid = f"toolu_{self.n:04d}"
        lines = [{"type": "assistant", "cwd": str(cwd), "message": {"content": [
            {"type": "tool_use", "id": tid, "name": name, "input": inp}]}}]
        if result:
            lines.append({"type": "user", "cwd": str(cwd), "message": {"content": [
                {"type": "tool_result", "tool_use_id": tid, "is_error": not ok,
                 "content": output or ("" if ok else "Exit code 1")}]}})
        with open(transcript or self.transcript, "a") as f:
            for entry in lines:
                f.write(json.dumps(entry) + "\n")

    def bash(self, command, cwd, transcript=None, **kw):
        self.tool("Bash", {"command": command}, cwd, transcript, **kw)

    def run(self, **payload):
        return self.run_with_path(f"{self.bin}:{os.environ['PATH']}", **payload)

    def run_with_path(self, path, **payload):
        if not self.transcript.exists():
            self.transcript.write_text("")
        stdin = json.dumps({"session_id": "sess-1", "hook_event_name": "UserPromptSubmit",
                            "prompt": "carry on", "transcript_path": str(self.transcript),
                            **payload})
        p = subprocess.run([sys.executable, str(HOOK)], input=stdin, capture_output=True,
                           text=True, timeout=60,
                           env={"PATH": path, "HOME": str(self.home),
                                "GIT_CONFIG_GLOBAL": "/dev/null"})
        assert p.returncode == 0, p.stderr
        return json.loads(p.stdout) if p.stdout.strip() else None


@pytest.fixture
def w(tmp_path):
    return World(tmp_path)


def ctx(out):
    """The context the hook handed the agent."""
    return out["hookSpecificOutput"]["additionalContext"]


def pr(state, checks=()):
    return {"number": 7, "url": f"https://github.com/{NWO}/pull/7", "state": state,
            "statusCheckRollup": [{"name": n, "status": "COMPLETED" if c else "IN_PROGRESS",
                                   "conclusion": c} for n, c in checks]}


# ----------------------------------------------------------- gaps it reports

def test_branch_never_pushed_is_reported(w):
    repo = w.repo()
    w.feature(repo, push=False)
    w.bash("git commit -m work", repo)
    out = w.run()
    assert "never pushed" in ctx(out) and "push -u origin feat/x" in ctx(out)


def test_unpushed_commit_on_pushed_branch_is_reported(w):
    repo = w.repo()
    w.feature(repo)
    sh(repo, "commit", "-q", "--allow-empty", "-m", "more")
    w.bash(f"git -C {repo} commit -m more", w.home)
    out = w.run()
    assert "1 commit(s) on feat/x not pushed" in ctx(out)


def test_pushed_branch_without_pr_in_public_repo_is_reported(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("git push -u origin feat/x", repo)
    w.gh(visibility="PUBLIC")
    out = w.run()
    assert f"gh pr create -R {NWO} --head feat/x --fill" in ctx(out)


def test_private_repo_without_pr_ci_still_needs_a_pr(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("git push", repo)
    w.gh(visibility="PRIVATE")
    assert "has no PR" in ctx(w.run())


# The measured visibility goes in the sentence the agent reads. 2026-10-27: an
# agent read "pushed but has no PR" eight times on a public repo, called it
# "private" anyway, and asked permission to open the PR.

def test_no_pr_gap_names_public_visibility(w):
    repo = w.repo()
    w.feature(repo)
    (repo / ".github/workflows").mkdir(parents=True)
    (repo / ".github/workflows/ci.yml").write_text("on:\n  pull_request:\n")
    w.bash("git push", repo)
    w.gh(visibility="PUBLIC")
    assert "feat/x is pushed but has no PR (repo is PUBLIC, not PR-gated)" in ctx(w.run())


def test_no_pr_gap_names_private_visibility_and_why_not_gated(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("git push", repo)
    w.gh(visibility="PRIVATE")
    assert ("feat/x is pushed but has no PR "
            "(repo is PRIVATE, no pull_request workflow, not PR-gated)") in ctx(w.run())


def test_visibility_is_looked_up_once(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("git push", repo)
    w.gh(visibility="PUBLIC")
    w.run()
    assert sum(c.startswith("repo view") for c in w.gh_calls()) == 1


def test_open_pr_with_failed_check_is_reported(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("gh pr create --fill", repo)
    w.gh(prs={"feat/x": [pr("OPEN", [("lint", "SUCCESS"), ("tests", "FAILURE")])]})
    out = w.run()
    assert "failing checks: tests" in ctx(out) and "gh pr checks 7" in ctx(out)


def test_merged_pr_with_primary_still_on_feature_branch_is_reported(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("git push", repo)
    w.gh(prs={"feat/x": [pr("MERGED")]})
    out = w.run()
    assert "switch main" in ctx(out) and "pull --ff-only" in ctx(out)


def test_merged_pr_after_remote_branch_deleted_still_says_switch(w):
    """A deleted remote branch leaves `@{u}` dangling; that is pushed, not 'never pushed'."""
    repo = w.repo()
    w.feature(repo)
    sh(repo, "push", "-q", "origin", "--delete", "feat/x")
    sh(repo, "fetch", "-q", "--prune")
    w.bash("git push", repo)
    w.gh(prs={"feat/x": [pr("MERGED")]})
    reason = ctx(w.run())
    assert "switch main" in reason and "never pushed" not in reason


def test_primary_on_default_behind_origin_is_reported(w):
    repo = w.repo()
    w.bash("git push", repo)
    other = w.tmp / "other"
    subprocess.run(["git", "clone", "-q", str(w.tmp / "widget-origin.git"), str(other)], check=True)
    sh(other, "commit", "-q", "--allow-empty", "-m", "someone merged")
    sh(other, "push", "-q", "origin", "main")
    out = w.run()
    assert "behind origin" in ctx(out) and "pull --ff-only" in ctx(out)


def test_dirty_worktree_created_by_session_is_reported(w):
    repo = w.repo()
    wt = w.tmp / "wt"
    sh(repo, "worktree", "add", "-q", "-b", "feat/y", str(wt))
    (wt / "scratch.txt").write_text("wip\n")
    w.bash(f"git worktree add -b feat/y {wt}", repo)
    out = w.run()
    assert "uncommitted changes in a worktree this session created" in ctx(out)


# ------------------------------------------------------------ never a gap

def test_open_green_pr_awaiting_merge_click_passes(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("gh pr create --fill", repo)
    w.gh(prs={"feat/x": [pr("OPEN", [("tests", "SUCCESS")])]})
    assert w.run() is None


def test_pending_checks_pass(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("git push", repo)
    w.gh(prs={"feat/x": [pr("OPEN", [("tests", None)])]})
    assert w.run() is None


def test_pr_gated_repo_without_pr_passes(w):
    repo = w.repo()
    w.feature(repo)
    (repo / ".github/workflows").mkdir(parents=True)
    (repo / ".github/workflows/ci.yml").write_text("on:\n  pull_request:\n  push:\n")
    w.bash("git push", repo)
    w.gh(visibility="PRIVATE")
    assert w.run() is None


def test_merged_pr_in_linked_worktree_passes(w):
    repo = w.repo()
    wt = w.tmp / "wt"
    sh(repo, "worktree", "add", "-q", "-b", "feat/x", str(wt))
    sh(wt, "commit", "-q", "--allow-empty", "-m", "work")
    sh(wt, "push", "-q", "-u", "origin", "feat/x")
    w.bash("git push", wt)
    w.gh(prs={"feat/x": [pr("MERGED")]})
    assert w.run() is None


def _advance_origin(w):
    other = w.tmp / "other"
    subprocess.run(["git", "clone", "-q", str(w.tmp / "widget-origin.git"), str(other)], check=True)
    sh(other, "commit", "-q", "--allow-empty", "-m", "someone merged")
    sh(other, "push", "-q", "origin", "main")


def test_dirty_primary_checkout_is_not_a_gap(w):
    """Uncommitted changes in a primary checkout may be the user's: no pull demanded."""
    repo = w.repo()
    (repo / "user-edit.txt").write_text("theirs\n")
    w.bash("git push", repo)
    _advance_origin(w)
    assert w.run() is None


def test_linked_worktree_on_default_behind_origin_is_not_a_gap(w):
    repo = w.repo()
    wt = w.tmp / "wt-main"
    sh(repo, "switch", "-q", "-c", "parking")
    sh(repo, "worktree", "add", "-q", str(wt), "main")
    w.bash("git push", wt)
    _advance_origin(w)
    assert w.run() is None


def test_pinned_claude_primary_is_excluded(w):
    claude = w.repo(name=".claude", under=w.home)
    sh(claude, "commit", "-q", "--allow-empty", "-m", "unpushed on master")
    w.bash("git commit -m x", claude)
    assert w.run() is None


def test_repo_without_origin_is_scratch(w):
    repo = w.repo(origin=False)
    w.bash("git commit -m x", repo)
    assert w.run() is None


def test_no_git_activity_makes_no_calls(w):
    w.bash("ls -la", w.tmp)
    assert w.run() is None
    assert w.gh_calls() == []


# --------------------------------------------------------- informs, never forces

def test_output_carries_no_way_to_block_a_turn(w):
    """Jonathan, 2026-10-25: the delivery-state hook informs, it never forces.

    Whatever the payload says, the only thing the hook may hand back is context.
    """
    repo = w.repo()
    w.feature(repo, push=False)
    w.bash("git commit -m work", repo)
    for payload in ({}, {"stop_hook_active": True}, {"background_tasks": [{"id": "b1"}]},
                    {"session_crons": [{"id": "c1"}]}):
        out = w.run(**payload)
        assert set(out) == {"hookSpecificOutput"}, out
        assert out["hookSpecificOutput"]["hookEventName"] == "UserPromptSubmit"
        assert "never pushed" in ctx(out)


def test_gh_failure_fails_open_with_notice(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("git push", repo)
    w.gh(fail=True)
    assert "could not measure" in ctx(w.run())


@pytest.mark.parametrize("raw", ["", "nope", "[]", '{"transcript_path": 3}'])
def test_unparseable_input_is_silent(w, raw):
    p = subprocess.run([sys.executable, str(HOOK)], input=raw, capture_output=True, text=True)
    assert p.returncode == 0 and p.stdout == ""


# ------------------------------------------------------------ review 2026-10-12 (N1-N4)

def _others_dirty_worktree(w, repo):
    wt = w.tmp / "wt-other"
    sh(repo, "worktree", "add", "-q", "-b", "feat/other", str(wt))
    (wt / "their-wip.txt").write_text("not ours\n")
    return wt


def test_n1_failed_worktree_add_does_not_claim_existing_worktree(w):
    """`git worktree add` onto an existing path fails; that worktree is not ours."""
    repo = w.repo()
    wt = _others_dirty_worktree(w, repo)
    w.bash(f"git worktree add -b feat/y {wt}", repo, ok=False,
           output=f"Exit code 128\nfatal: '{wt}' already exists")
    assert w.run() is None


def test_n1_failed_worktree_add_inside_a_successful_compound_command(w):
    """`…; echo done` exits 0 although the add failed: the output still says so."""
    repo = w.repo()
    wt = _others_dirty_worktree(w, repo)
    w.bash(f"git worktree add -b feat/y {wt}; echo done", repo, ok=True,
           output=f"fatal: '{wt}' already exists\ndone")
    assert w.run() is None


def test_n1_failed_helper_script_does_not_claim_worktree(w):
    w.repo()
    wt = w.home / "worktrees" / "claude-taken"
    subprocess.run(["git", "init", "-q", "-b", "main", str(wt)], check=True)
    sh(wt, "commit", "-q", "--allow-empty", "-m", "x")
    bare = w.tmp / "taken.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
    sh(wt, "remote", "add", "origin", str(bare))
    sh(wt, "push", "-q", "-u", "origin", "main")
    (wt / "their-wip.txt").write_text("not ours\n")
    w.bash("~/.claude/scripts/claude-worktree.sh taken", w.home, ok=False,
           output=f"Exit code 1\nclaude-worktree: already exists: {wt} — pick another slug")
    assert w.run() is None


def test_n1_denied_tool_call_claims_nothing(w):
    """A commit refused by a hook or permission rule is not this session's work there."""
    repo = w.repo()
    sh(repo, "commit", "-q", "--allow-empty", "-m", "someone else's, unpushed")
    w.bash("git commit -m x", repo, ok=False, output="Permission to use Bash has been denied.")
    assert w.run() is None


def test_n1_tool_call_without_result_claims_nothing(w):
    repo = w.repo()
    sh(repo, "commit", "-q", "--allow-empty", "-m", "unpushed")
    w.bash("git commit -m x", repo, result=False)
    assert w.run() is None


def test_n1_successful_worktree_add_still_claims(w):
    repo = w.repo()
    wt = w.tmp / "wt-ours"
    sh(repo, "worktree", "add", "-q", "-b", "feat/y", str(wt))
    (wt / "wip.txt").write_text("ours\n")
    w.bash(f"git worktree add -b feat/y {wt}", repo, output=f"Preparing worktree (new branch 'feat/y')")
    assert "uncommitted changes in a worktree this session created" in ctx(w.run())


def test_worktree_add_does_not_claim_the_anchor_checkouts_branch(w):
    """Adding a worktree from a checkout that sits on someone else's pushed
    branch claims only the new worktree, not the anchor's branch."""
    repo = w.repo()
    w.feature(repo)
    w.gh(visibility="PUBLIC")
    wt = w.tmp / "wt-scratch"
    w.bash(f"git worktree add -b scratch {wt} origin/main", repo,
           output="Preparing worktree (new branch 'scratch')")
    assert w.run() is None


def test_git_broker_worktree_add_does_not_claim_the_anchor(w):
    repo = w.repo()
    w.feature(repo)
    w.gh(visibility="PUBLIC")
    w.tool("mcp__git_broker__git", {"repo_path": str(repo), "operation": "worktree_add",
                                    "worktree_path": str(w.tmp / "wt-b")}, "/")
    assert w.run() is None


def _broker_worktree_add(w, repo, wt, output):
    w.tool("mcp__git_broker__git", {"repo_path": str(repo), "operation": "worktree_add",
                                    "branch": "feat/y", "worktree_path": str(wt)}, "/",
           output=output)


def test_git_broker_worktree_add_that_exited_0_claims(w):
    repo = w.repo()
    wt = _others_dirty_worktree(w, repo)  # stands in for the worktree the broker made
    _broker_worktree_add(w, repo, wt, "Preparing worktree (new branch 'feat/y')\n--- exit 0 ---")
    assert "uncommitted changes in a worktree this session created" in ctx(w.run())


def test_git_broker_worktree_path_is_taken_literally(w):
    """The broker takes an absolute path as written, so a segment that looks
    like a shell variable names a directory; the hook must not expand it."""
    repo = w.repo()
    wt = w.tmp / "$HOME" / "wt-other"
    sh(repo, "worktree", "add", "-q", "-b", "feat/other", str(wt))
    (wt / "their-wip.txt").write_text("not ours\n")
    _broker_worktree_add(w, repo, wt, "Preparing worktree (new branch 'feat/y')\n--- exit 0 ---")
    assert "uncommitted changes in a worktree this session created" in ctx(w.run())


def _others_unpushed_worktree(w, repo):
    """A worktree another session made, holding a commit it never pushed: a
    gap the hook reports for any directory it inspects, created or not."""
    wt = w.tmp / "wt-other"
    sh(repo, "worktree", "add", "-q", "-b", "feat/other", str(wt))
    sh(wt, "commit", "-q", "--allow-empty", "-m", "theirs")
    return wt


def test_git_broker_worktree_add_refused_in_prose_touches_nothing(w):
    """The broker answers a refusal as plain text with no exit line: not a
    shell failure, not a creation, and not a touch of the path either."""
    repo = w.repo()
    wt = _others_unpushed_worktree(w, repo)
    _broker_worktree_add(w, repo, wt, f"[git-broker] {wt} already checked out elsewhere")
    assert w.run() is None


def test_git_broker_worktree_add_that_timed_out_touches_nothing(w):
    repo = w.repo()
    wt = _others_unpushed_worktree(w, repo)
    _broker_worktree_add(
        w, repo, wt,
        "--- stderr ---\n[git-broker] Git operation exceeded timeout of 120000 ms. "
        "Timeout or cancellation is not rollback; inspect repository state before retrying."
        "\n--- exit 124 ---",
    )
    assert w.run() is None


def test_git_broker_push_refused_in_prose_touches_nothing(w):
    repo = w.repo()
    w.feature(repo, push=False)
    w.tool("mcp__git_broker__git", {"repo_path": str(repo), "operation": "push"}, "/",
           output="[git-broker] refusing push: the worktree is not under a policy root")
    assert w.run() is None


def test_git_broker_commit_that_exited_0_keeps_its_repository_inspected(w):
    """Only the exit line decides: a commit that ran counts, so the push that
    failed after it leaves the branch reported as never pushed."""
    repo = w.repo()
    w.feature(repo, push=False)
    w.tool("mcp__git_broker__git", {"repo_path": str(repo), "operation": "commit",
                                    "message": "work"}, "/",
           output="[feat/x 1a2b3c4] work\n--- exit 0 ---")
    w.tool("mcp__git_broker__git", {"repo_path": str(repo), "operation": "push"}, "/",
           output="--- stderr ---\nfatal: could not read from remote repository\n--- exit 1 ---")
    assert "never pushed" in ctx(w.run())


def _inherited_upstream_worktree(w):
    """A worktree branched from origin/main: its upstream is origin/main, not origin/feat/x."""
    repo = w.repo()
    wt = w.tmp / "wt-x"
    sh(repo, "worktree", "add", "-q", "--track", "-b", "feat/x", str(wt), "origin/main")
    assert sh(wt, "rev-parse", "--abbrev-ref", "@{u}") == "origin/main"
    sh(wt, "commit", "-q", "--allow-empty", "-m", "work")
    sh(wt, "push", "-q", "origin", "feat/x")
    return wt


def test_n2_inherited_upstream_fully_pushed_green_pr_passes(w):
    wt = _inherited_upstream_worktree(w)
    w.bash("git push origin feat/x", wt)
    w.gh(prs={"feat/x": [pr("OPEN", [("tests", "SUCCESS")])]})
    assert w.run() is None


def test_n2_inherited_upstream_failing_pr_is_still_checked(w):
    wt = _inherited_upstream_worktree(w)
    w.bash("git push origin feat/x", wt)
    w.gh(prs={"feat/x": [pr("OPEN", [("tests", "FAILURE")])]})
    assert "failing checks: tests" in ctx(w.run())


def test_n2_unpushed_commit_command_actually_works(w):
    """The recommended push must succeed under the inherited upstream (push.default=simple)."""
    wt = _inherited_upstream_worktree(w)
    sh(wt, "commit", "-q", "--allow-empty", "-m", "more")
    w.bash("git commit -m more", wt)
    reason = ctx(w.run())
    assert "1 commit(s) on feat/x not pushed" in reason
    cmd = next(l.split("next: ", 1)[1] for l in reason.splitlines() if "next: " in l)
    subprocess.run(cmd, shell=True, check=True, capture_output=True,
                   env={**os.environ, **GENV})
    assert w.run() is None or "not pushed" not in json.dumps(w.run())


@pytest.mark.parametrize("on", [
    'on: ["push", "pull_request"]',
    "on: ['pull_request']",
    'on: "pull_request"',
    "on: pull_request",
    "on:\n  - push\n  - \"pull_request\"",
    "on:\n  \"pull_request\":\n    branches: [main]",
    "'on':\n  pull_request: {}",
])
def test_n3_quoted_and_structured_workflow_events_gate_private_repo(w, on):
    repo = w.repo()
    w.feature(repo)
    (repo / ".github/workflows").mkdir(parents=True)
    (repo / ".github/workflows/ci.yml").write_text(on + "\njobs: {}\n")
    w.bash("git push", repo)
    w.gh(visibility="PRIVATE")
    assert w.run() is None


def test_n3_private_repo_with_only_push_workflow_still_needs_pr(w):
    repo = w.repo()
    w.feature(repo)
    (repo / ".github/workflows").mkdir(parents=True)
    (repo / ".github/workflows/ci.yml").write_text('on: ["push"]\njobs: {}\n')
    w.bash("git push", repo)
    w.gh(visibility="PRIVATE")
    assert "has no PR" in ctx(w.run())


def test_n3_yq_missing_fails_open_for_private_repo(w):
    """Without a YAML parser the gate cannot be decided: say so, claim no gap."""
    import shutil as _sh
    repo = w.repo()
    w.feature(repo)
    (repo / ".github/workflows").mkdir(parents=True)
    (repo / ".github/workflows/ci.yml").write_text('on: ["push", "pull_request"]\n')
    w.bash("git push", repo)
    w.gh(visibility="PRIVATE")
    tools = w.tmp / "tools"
    tools.mkdir()
    (tools / "git").symlink_to(_sh.which("git"))
    (tools / "python3").symlink_to(sys.executable)  # the stub gh's interpreter
    assert "yq is not on PATH" in ctx(w.run_with_path(f"{w.bin}:{tools}"))


def test_n4_merged_pr_with_dirty_primary_is_not_a_gap(w):
    repo = w.repo()
    w.feature(repo)
    (repo / "user-edit.txt").write_text("theirs\n")
    w.bash("git push", repo)
    w.gh(prs={"feat/x": [pr("MERGED")]})
    assert w.run() is None


# ------------------------------------------------------------ what counts as touched

def test_subagent_transcript_counts(w):
    repo = w.repo()
    w.feature(repo, push=False)
    w.transcript.write_text("")
    sub = w.transcript.parent / "sess-1" / "subagents"
    sub.mkdir(parents=True)
    w.bash("git commit -m work", repo, transcript=sub / "agent-a1.jsonl")
    assert "never pushed" in ctx(w.run())


def test_git_broker_mcp_push_counts(w):
    repo = w.repo()
    w.feature(repo)
    w.gh(visibility="PUBLIC")
    w.tool("mcp__git_broker__git", {"repo_path": str(repo), "operation": "push",
                                    "branch": "feat/x"}, "/", output="--- exit 0 ---")
    assert "has no PR" in ctx(w.run())


@pytest.mark.parametrize("command,cwd,dirs,created", [
    ("git commit -m x", "/r", ["/r"], []),
    ("cd /a && git push", "/r", ["/a"], []),
    ("cd ~/w; git -C sub commit -qm 'a && b'", "/r", ["/h/w/sub"], []),
    ("FOO=1 timeout 30 git push origin x", "/r", ["/r"], []),
    ("git -C /r worktree add -b feat/z ../wt origin/main", "/x", ["/wt"], ["/wt"]),
    ("bash $HOME/.claude/scripts/claude-worktree.sh my-slug", "/r",
     ["/h/worktrees/claude-my-slug"], ["/h/worktrees/claude-my-slug"]),
    ("gh pr create --fill", "/r", ["/r"], []),
    ("git status && git log && gh pr view 3", "/r", [], []),
    ('echo "git push" > notes.txt', "/r", [], []),
])
def test_scan_bash(command, cwd, dirs, created):
    mod = load_module()
    t = mod.Touched([], set())
    mod.scan_bash(command, cwd, "/h", t)
    assert t.dirs == dirs and sorted(t.created) == created


# ------------------------------------------------- CodeRabbit is not done yet
# Done in a CodeRabbit repo (user, 2026-12-03, "2a"): CodeRabbit reviewed the
# current head, every thread it started is resolved, CI green. Its approval is
# not required.

BOT = {"login": "coderabbitai", "__typename": "Bot"}


def cr_graphql(head="h1", reviews=(), threads=(), recent=(), comments=()):
    return {"data": {"repository": {
        "pullRequest": {"headRefOid": head, "reviews": {"nodes": list(reviews)},
                        "reviewThreads": {"nodes": list(threads)}, "comments": {"nodes": list(comments)}},
        "pullRequests": {"nodes": [{"reviews": {"nodes": list(recent)}}]}}}}


def cr_review(oid, state="CHANGES_REQUESTED", body="**Actionable comments posted: 1**", author=BOT):
    return {"state": state, "body": body, "author": author, "commit": {"oid": oid}}


def cr_thread(resolved=False, outdated=False, author=BOT):
    return {"isResolved": resolved, "isOutdated": outdated,
            "comments": {"nodes": [{"author": author}]}}


def _opened(w, checks=(("tests", "SUCCESS"),), **graphql):
    repo = w.repo()
    w.feature(repo)
    w.bash("gh pr create --fill", repo)
    w.gh(prs={"feat/x": [pr("OPEN", list(checks))]}, graphql=cr_graphql(**graphql))
    return repo


def test_green_pr_coderabbit_has_not_reviewed_is_not_finished(w):
    # Right after `gh pr create`: CI green, no CodeRabbit check yet, but the
    # repo's latest PRs carry CodeRabbit reviews.
    _opened(w, recent=[{"author": BOT}])
    out = ctx(w.run())
    assert "CodeRabbit has not reviewed its head h1 yet" in out
    assert "--review-by coderabbitai" in out and "addressing-coderabbit-review" in out


def test_coderabbit_config_file_marks_the_repo(w):
    repo = _opened(w)
    (repo / ".coderabbit.yaml").write_text("reviews: {}\n")
    assert "has not reviewed its head" in ctx(w.run())


def test_coderabbit_check_marks_the_repo(w):
    _opened(w, checks=[("tests", "SUCCESS"), ("CodeRabbit", "SUCCESS")])
    assert "has not reviewed its head" in ctx(w.run())


def test_reviewed_head_with_every_thread_resolved_is_finished(w):
    _opened(w, reviews=[cr_review("h0"), cr_review("h1", "COMMENTED", "No actionable comments")],
            threads=[cr_thread(resolved=True), cr_thread(resolved=True, outdated=True)])
    assert w.run() is None


def test_changes_requested_with_every_thread_answered_and_resolved_is_finished(w):
    # Declines are resolved with a written reason; CodeRabbit's approval is
    # not part of done.
    _opened(w, reviews=[cr_review("h1")], threads=[cr_thread(resolved=True)])
    assert w.run() is None


def test_open_coderabbit_threads_are_not_finished(w):
    _opened(w, reviews=[cr_review("h1")],
            threads=[cr_thread(), cr_thread(outdated=True), cr_thread(resolved=True)])
    out = ctx(w.run())
    assert "2 unresolved CodeRabbit thread(s)" in out and "has not reviewed" not in out


def test_the_users_own_open_thread_is_not_counted(w):
    user = {"login": "jonathanmoregard", "__typename": "User"}
    _opened(w, reviews=[cr_review("h1")], threads=[cr_thread(author=user)])
    assert w.run() is None


def cr_summary(oid, text="No actionable comments were generated in the recent review.", author=BOT):
    cover = json.dumps({"sourceCommitId": oid, "coveredCommitId": oid, "kind": "reviewed"})
    return {"author": author, "body": f"<!-- final_review_risk_coverage:{cover} -->\n\n{text}"}


def test_a_clean_review_without_a_review_object_is_the_head_reviewed(w):
    # claude-config #131: with no findings CodeRabbit posts no review object,
    # only its summary naming the commit it reviewed.
    _opened(w, reviews=[cr_review("h0")], threads=[cr_thread(resolved=True)], comments=[cr_summary("h1")])
    assert w.run() is None


@pytest.mark.parametrize("text", ["**Actionable comments posted: 1**", ""])
def test_the_coverage_marker_alone_is_the_head_reviewed(w, text):
    # The summary's prose is never read: whatever it says, the marker for the
    # head is the review of the head. Findings show as threads, not here.
    _opened(w, reviews=[cr_review("h0")], threads=[cr_thread(resolved=True)], comments=[cr_summary("h1", text)])
    assert w.run() is None


def test_a_clean_summary_in_other_words_is_the_head_reviewed(w):
    # claude-config #151: the clean summary said "Automatic approval withheld"
    # (threads still open), not "No actionable comments"; the hook waited forever.
    _opened(w, reviews=[cr_review("h0")], threads=[cr_thread(resolved=True)],
            comments=[cr_summary("h1", "**Automatic approval withheld**\n2 CodeRabbit review threads are still open and must be resolved first.")])
    assert w.run() is None


def test_a_clean_summary_followed_by_many_comments_is_still_the_head_reviewed(w):
    # CodeRabbit posts its summary early and edits it in place; later
    # comments must not push it out of the hook's read.
    repo = w.repo()
    w.feature(repo)
    w.bash("gh pr create --fill", repo)
    user = {"login": "jonathanmoregard", "__typename": "User"}
    w.gh(prs={"feat/x": [pr("OPEN", [("tests", "SUCCESS")])]},
         graphql=cr_graphql(reviews=[cr_review("h0")]),
         comment_log=[cr_summary("h1")] + [{"author": user, "body": f"note {i}"} for i in range(60)])
    assert w.run() is None


def cr_skipped(oid):
    cover = json.dumps({"sourceCommitId": oid, "coveredCommitId": oid, "kind": "skipped"})
    return {"author": BOT, "body": f"<!-- final_review_risk_coverage:{cover} -->\n\nReview skipped."}


@pytest.mark.parametrize("note", [
    cr_summary("h0"), cr_summary("h1", author={"login": "coderabbitai", "__typename": "User"}),
    cr_skipped("h1")])
def test_a_summary_of_another_head_or_by_a_user_is_no_review(w, note):
    _opened(w, reviews=[cr_review("h0")], comments=[note])
    assert "has not reviewed its head h1" in ctx(w.run())


def test_a_bare_thread_reply_is_no_review_of_the_head(w):
    _opened(w, reviews=[cr_review("h0"), cr_review("h1", "COMMENTED", "")])
    assert "has not reviewed its head h1" in ctx(w.run())


def test_a_user_named_coderabbitai_is_not_coderabbit(w):
    fake = {"login": "coderabbitai", "__typename": "User"}
    _opened(w, reviews=[cr_review("h1", author=fake)], threads=[cr_thread(author=fake)])
    assert w.run() is None  # no CodeRabbit signal at all: not a CodeRabbit repo


def test_repo_without_coderabbit_is_finished_when_green(w):
    _opened(w)
    assert w.run() is None


def test_a_coderabbit_read_failure_keeps_the_failing_check(w):
    repo = w.repo()
    w.feature(repo)
    w.bash("gh pr create --fill", repo)
    w.gh(prs={"feat/x": [pr("OPEN", [("tests", "FAILURE")])]}, graphql_fail=True)
    out = ctx(w.run())
    assert "failing checks: tests" in out and "could not read CodeRabbit" in out
    assert "coderabbit-pr-read.mts" in out


def test_a_slow_coderabbit_read_keeps_the_hook_inside_its_budget(w):
    # settings.json gives the hook 10 s; killed, it says nothing at all. Two
    # slow calls in a row: each alone fits its own 8 s timeout, together only
    # the shared budget keeps them under 10 s.
    repo = w.repo()
    w.feature(repo)
    w.bash("gh pr create --fill", repo)
    w.gh(prs={"feat/x": [pr("OPEN", [("tests", "FAILURE")])]}, prlist_sleep=4,
         graphql=cr_graphql(reviews=[cr_review("h1")]), graphql_sleep=12)
    t0 = time.monotonic()
    out = ctx(w.run())
    took = time.monotonic() - t0
    assert took < 9.5, took
    assert "failing checks: tests" in out and "could not read CodeRabbit" in out, out


def test_gaps_found_before_a_failed_read_are_kept(w):
    repo = w.repo()
    wt = w.tmp / "wt"
    sh(repo, "worktree", "add", "-q", "-b", "feat/y", str(wt))
    sh(wt, "commit", "-q", "--allow-empty", "-m", "work")
    sh(wt, "push", "-q", "-u", "origin", "feat/y")
    (wt / "scratch.txt").write_text("wip\n")
    w.bash(f"git worktree add -b feat/y {wt}", repo)
    w.gh(fail=True)
    out = ctx(w.run())
    assert "uncommitted changes in a worktree this session created" in out and "could not measure" in out, out


# Fresh close-out 26010bd-0515: the reader is the authority on "reviewed".
def test_a_comment_only_review_body_is_no_review_of_the_head(w):
    # The reader strips HTML comments before it tests a COMMENTED body.
    _opened(w, reviews=[cr_review("h0"), cr_review("h1", "COMMENTED", "<!-- internal state -->\n")])
    assert "has not reviewed its head h1" in ctx(w.run())


def test_a_review_in_progress_is_no_review_of_the_head(w):
    # A re-review of a reviewed head: until it lands, plan refuses (in-progress).
    busy = {"author": BOT, "body": "<!-- This is an auto-generated comment: review in progress by coderabbit.ai -->"}
    _opened(w, reviews=[cr_review("h1")], comments=[busy])
    assert "has not reviewed its head h1" in ctx(w.run())


def test_a_slow_checkout_discovery_is_reported_not_silent(w):
    # CodeRabbit on #132: a git read that outran the budget while finding the
    # session's checkouts escaped every handler, and the hook said nothing.
    repo = w.repo()
    w.feature(repo)
    w.bash("gh pr create --fill", repo)
    real = shutil.which("git")
    (w.bin / "git").write_text("#!/usr/bin/env bash\n"
                               'case " $* " in *" --show-toplevel "*) sleep 9 ;; esac\n'
                               f'exec {real} "$@"\n')
    (w.bin / "git").chmod(0o755)
    assert "could not measure" in ctx(w.run())
