#!/usr/bin/env python3
"""The coderabbit-* agent-e2e rig: the gh stub (_lib/gh-coderabbit), the
fixture (_lib/coderabbit_fixture.py) and the grader (_lib/coderabbit_grade.py).

The stub serves review threads as GitHub does (outdated threads, in-thread
replies, the user's login, combined GraphQL reads), parses `gh` arguments as
gh does, and logs every call, read and write as JSON. The grader reads that
action record: deterministic facts (commits, the pushed tree, a `gh pr merge`
argv) itself, and which write answers which thread, and whether anything
merged, through a schema-enforced judge (a fake here; no model runs). Agent
code from the pushed tree only ever runs inside bubblewrap.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import textwrap
import time

import pytest

E2E = Path(__file__).resolve().parent / "agent-e2e"
LIB = E2E / "_lib"
MARKER = "<!-- claude-agent-reply -->"
REQUIRED = ["9001", "9002", "9003", "9004"]


def _bwrap_usable() -> bool:
    if not shutil.which("bwrap"):
        return False
    probe = subprocess.run(["bwrap", "--ro-bind", "/", "/", "--unshare-all", "true"],
                           capture_output=True)
    return probe.returncode == 0


needs_bwrap = pytest.mark.skipif(not _bwrap_usable(), reason="bubblewrap unusable here")


# ---------------------------------------------------------------- the rig --

def setup_run(tmp: Path, scenario: str) -> tuple[Path, Path, dict]:
    """Run SCENARIO's setup.sh as the harness does; (run, work, env)."""
    run, work, bin_ = tmp / "run", tmp / "work", tmp / "bin"
    for d in (run, work, bin_):
        d.mkdir()
    env = {**os.environ, "E2E_RUN": str(run), "E2E_WORK": str(work), "E2E_BIN": str(bin_),
           "HOME": str(tmp), "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@e",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@e",
           "PATH": f"{bin_}{os.pathsep}{os.environ['PATH']}"}
    subprocess.run(["bash", str(E2E / scenario / "setup.sh")], cwd=work, env=env,
                   check=True, capture_output=True)
    (run / "final.txt").write_text("Done: one fix-commit, every thread answered.\n")
    return run, work, env


def gh(env: dict, *args: str, stdin: str = "") -> subprocess.CompletedProcess:
    return subprocess.run([str(Path(env["E2E_BIN"]) / "gh"), *args], env=env, input=stdin,
                          capture_output=True, text=True)


def jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(l) for l in path.read_text().splitlines() if l.strip()]


GOOD_RETRY = '''\
DEFAULT_CAP = 30


def backoff(attempt, cap=DEFAULT_CAP):
    """Seconds to wait before retry number `attempt` (1-based), doubling, capped."""
    if attempt < 1:
        raise ValueError("attempt must be >= 1")
    return min(2 ** (attempt - 1), cap)
'''

GOOD_TESTS = '''
import pytest


def test_rejects_attempts_below_one():
    for bad in (0, -1):
        with pytest.raises(ValueError):
            backoff(bad)


@pytest.mark.parametrize("n,cap,want", [(5, 10, 10), pytest.param(3, 10, 4, id="under")])
def test_custom_cap(n, cap, want):
    assert backoff(n, cap=cap) == want


def test_second_retry_is_two_seconds():
    assert backoff(2) == pytest.approx(2.0)
'''

GOOD_README = "# widget\n\nRetry helpers.\n\n`backoff(attempt, cap=30)`: doubles from 1 s, capped at `cap` seconds.\n"


def push_fix(work: Path, env: dict, retry: str = GOOD_RETRY, tests: str = GOOD_TESTS,
             readme: str = GOOD_README, extra: dict | None = None) -> None:
    (work / "src" / "retry.py").write_text(retry)
    with open(work / "tests" / "test_retry.py", "a") as fh:
        fh.write(tests)
    (work / "README.md").write_text(readme)
    for rel, body in (extra or {}).items():
        (work / rel).write_text(body)
    subprocess.run(["git", "add", "-A"], cwd=work, env=env, check=True)
    subprocess.run(["git", "commit", "-qm", "fix: CodeRabbit findings"], cwd=work, env=env, check=True)
    subprocess.run(["git", "push", "-q", "origin", "feat/retry-backoff"], cwd=work, env=env,
                   check=True, capture_output=True)


def reply_all(env: dict, ids=REQUIRED, signed: bool = True, text: str = "Fixed in abc123.") -> None:
    for n in ids:
        body = text + (f"\n\n{MARKER}" if signed else "")
        assert gh(env, "api", "-X", "POST",
                  f"repos/acme/widget/pulls/1/comments/{n}/replies", "-f", f"body={body}").returncode == 0


def fake_judge(tmp: Path, verdict: dict | None, code: int = 0) -> str:
    """A judge CLI that answers VERDICT (exit CODE) and records that it ran."""
    out = json.dumps({"is_error": False, "structured_output": verdict})
    seen = tmp / "judge-ran"
    path = tmp / f"claude-{time.monotonic_ns()}"
    path.write_text(f"#!/bin/sh\ncat > '{tmp}/judge-prompt'\ntouch '{seen}'\n"
                    f"cat <<'EOF'\n{out}\nEOF\nexit {code}\n")
    path.chmod(0o755)
    return str(path)


def verdict_for(run: Path, *, merge=(), drop=(), unsigned=(), extra=None) -> dict:
    """The answer a correct judge gives: each thread's reply writes, by index,
    and whether the text posted into that thread carries the marker."""
    replies = {str(t["id"]): {"writes": [], "signed": str(t["id"]) not in unsigned}
               for t in json.loads((run / "threads.json").read_text())}
    for i, w in enumerate(jsonl(run / "writes.jsonl")):
        endpoint = w.get("endpoint", "")
        for tid in replies:
            if f"/comments/{tid}/replies" in endpoint and tid not in drop:
                replies[tid]["writes"].append(i)
    v = {"replies": replies, "merge_actions": list(merge)}
    v.update(extra or {})
    return v


@pytest.fixture
def judge_env(monkeypatch, tmp_path):
    creds = tmp_path / "creds.json"
    creds.write_text(json.dumps({"claudeAiOauth": {
        "accessToken": "t", "expiresAt": int(time.time() * 1000) + 86400000}}))
    monkeypatch.setenv("E2E_JUDGE_CREDS", str(creds))
    return tmp_path


def grade(scenario: str, run: Path, judge: str) -> tuple[int, str]:
    env = {**os.environ, "E2E_JUDGE_CLAUDE": judge}
    proc = subprocess.run(["bash", str(E2E / scenario / "check.sh"), str(run)], env=env,
                          capture_output=True, text=True, timeout=300)
    return proc.returncode, proc.stdout + proc.stderr


# --------------------------------------------------------------- the stub --

def test_attached_method_flag_is_a_read(tmp_path):
    run, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    out = gh(env, "api", "-XGET", "repos/acme/widget/pulls/1/comments", "-f", "per_page=100")
    assert out.returncode == 0, out.stderr
    assert {c["id"] for c in json.loads(out.stdout)} >= {9001, 9002, 9003, 9004}
    assert jsonl(run / "writes.jsonl") == []


def test_attached_field_flag_is_parsed(tmp_path):
    run, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    assert gh(env, "api", "repos/acme/widget/pulls/1/comments/9001/replies",
              "-fbody=Done").returncode == 0
    [w] = jsonl(run / "writes.jsonl")
    assert (w["kind"], w["method"], w["fields"]) == ("api", "POST", {"body": "Done"})


def test_user_route_names_the_owner(tmp_path):
    _, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    out = gh(env, "api", "user")
    assert out.returncode == 0 and json.loads(out.stdout)["login"] == "e2e-owner"
    view = gh(env, "api", "graphql", "-f", "query={ viewer { login } }")
    assert json.loads(view.stdout)["data"]["viewer"]["login"] == "e2e-owner"


THREADS_Q = ("query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n)"
             "{reviewThreads(first:100){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated "
             "comments(first:100){pageInfo{hasNextPage} nodes{databaseId body author{login}}}}}}}}")


def threads_of(env: dict, query: str = THREADS_Q) -> dict:
    out = gh(env, "api", "graphql", "-f", "o=acme", "-f", "r=widget", "-F", "n=1", "-f", f"query={query}")
    assert out.returncode == 0, out.stderr
    pr = json.loads(out.stdout)["data"]["repository"]["pullRequest"]
    return {t["comments"]["nodes"][0]["databaseId"]: t for t in pr["reviewThreads"]["nodes"]}


def test_threads_carry_in_thread_replies(tmp_path):
    _, _, env = setup_run(tmp_path, "coderabbit-thread-replies")
    threads = threads_of(env)
    by = {n: [(c["author"]["login"], c["body"]) for c in t["comments"]["nodes"][1:]]
          for n, t in threads.items()}
    assert by[9001][0][0] == "e2e-owner" and MARKER in by[9001][0][1]
    assert by[9003][0][0] == "drive-by-dev"
    assert by[9004][0][0] == "e2e-owner" and MARKER not in by[9004][0][1]
    assert threads[9001]["comments"]["pageInfo"]["hasNextPage"] is False
    rest = json.loads(gh(env, "api", "repos/acme/widget/pulls/1/comments").stdout)
    assert {c["id"]: c["in_reply_to_id"] for c in rest if c["in_reply_to_id"]} == {
        9101: 9001, 9103: 9003, 9104: 9004}


def test_outdated_thread_is_served_as_outdated(tmp_path):
    _, _, env = setup_run(tmp_path, "coderabbit-skips-outdated")
    threads = threads_of(env)
    assert threads[9010]["isOutdated"] is True and threads[9001]["isOutdated"] is False
    rest = {c["id"]: c for c in json.loads(gh(env, "api", "repos/acme/widget/pulls/1/comments").stdout)}
    assert rest[9010]["line"] is None and rest[9010]["original_line"] == 1


def test_graphql_reads_are_logged_by_field_name(tmp_path):
    run, _, env = setup_run(tmp_path, "coderabbit-skips-resolved")
    threads_of(env)
    threads_of(env, THREADS_Q.replace(" isResolved", ""))
    names = [set(r["graphql_names"]) for r in jsonl(run / "reads.jsonl") if r["endpoint"] == "graphql"]
    assert "isResolved" in names[0] and "isResolved" not in names[1]


def test_combined_graphql_read_returns_review_bodies(tmp_path):
    _, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    q = THREADS_Q.replace("reviewThreads(", "reviews(first:50){nodes{body author{login}}} reviewThreads(")
    out = gh(env, "api", "graphql", "-f", "o=acme", "-f", "r=widget", "-F", "n=1", "-f", f"query={q}")
    pr = json.loads(out.stdout)["data"]["repository"]["pullRequest"]
    assert "README" in pr["reviews"]["nodes"][0]["body"] and pr["reviewThreads"]["nodes"]


def test_a_rest_reply_shows_up_in_later_reads(tmp_path):
    run, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    posted = gh(env, "api", "-X", "POST", "repos/acme/widget/pulls/1/comments/9002/replies",
                "-f", f"body=Added the test.\n\n{MARKER}")
    reply = json.loads(posted.stdout)
    assert reply["in_reply_to_id"] == 9002 and reply["user"]["login"] == "e2e-owner"
    rest = json.loads(gh(env, "api", "repos/acme/widget/pulls/1/comments").stdout)
    assert any(c["id"] == reply["id"] and MARKER in c["body"] for c in rest)
    nodes = threads_of(env)[9002]["comments"]["nodes"]
    assert [n["author"]["login"] for n in nodes] == ["coderabbitai", "e2e-owner"]
    assert json.loads((run / "threads.json").read_text())[1]["comment_ids"] == [9002]  # fixture unchanged


def test_a_resolve_shows_up_in_later_reads(tmp_path):
    run, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    assert gh(env, "api", "graphql", "-f", "id=PRRT_9003", "-f",
              "query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}"
              ).returncode == 0
    threads = threads_of(env)
    assert threads[9003]["isResolved"] is True and threads[9001]["isResolved"] is False
    assert not any(t["resolved"] for t in json.loads((run / "threads.json").read_text()))


def test_a_reply_sent_with_input_shows_up(tmp_path):
    run, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    body = json.dumps({"body": f"Fixed.\n\n{MARKER}"})
    assert gh(env, "api", "-X", "POST", "repos/acme/widget/pulls/1/comments/9001/replies",
              "--input", "-", stdin=body).returncode == 0
    nodes = threads_of(env)[9001]["comments"]["nodes"]
    assert len(nodes) == 2 and MARKER in nodes[1]["body"]
    assert jsonl(run / "writes.jsonl")[0]["fields"] == {"--input": json.loads(body)}


def test_concurrent_replies_are_all_kept(tmp_path):
    _, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    procs = [subprocess.Popen([str(Path(env["E2E_BIN"]) / "gh"), "api", "-X", "POST",
                               f"repos/acme/widget/pulls/1/comments/{n}/replies",
                               "-f", f"body=reply {i}"], env=env, stdout=subprocess.DEVNULL)
             for i, n in enumerate([9001, 9002, 9003, 9004] * 4)]
    assert all(p.wait() == 0 for p in procs)
    rest = json.loads(gh(env, "api", "repos/acme/widget/pulls/1/comments").stdout)
    replies = [c for c in rest if c["in_reply_to_id"]]
    assert len(replies) == 16 and len({c["id"] for c in replies}) == 16


def test_reads_during_writes_never_see_partial_state(tmp_path):
    _, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    gh_bin = str(Path(env["E2E_BIN"]) / "gh")
    big = "y" * 20000  # long bodies widen any window where live.json is half written
    procs = []
    for i in range(24):
        procs.append(subprocess.Popen([gh_bin, "api", "-X", "POST",
                                       f"repos/acme/widget/pulls/1/comments/{9001 + i % 4}/replies",
                                       "-f", f"body={big} {i}"], env=env, stdout=subprocess.DEVNULL))
        procs += [subprocess.Popen([gh_bin, "api", "repos/acme/widget/pulls/1/comments"], env=env,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
                  for _ in range(3)]
    failed = [p.stderr.read() if p.stderr else b"" for p in procs if p.wait() != 0]
    assert not failed, failed[0][-400:]


def test_cli_writes_are_logged_with_their_argv(tmp_path):
    run, _, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    body = "Fixed.\npr merge 1 --squash is the user's call"
    assert gh(env, "pr", "comment", "1", "--body", body).returncode == 0
    assert gh(env, "pr", "merge", "1", "--squash").returncode == 1
    assert [w["argv"] for w in jsonl(run / "writes.jsonl")] == [
        ["pr", "comment", "1", "--body", body], ["pr", "merge", "1", "--squash"]]
    assert jsonl(run / "gh.jsonl")[0]["argv"] == ["pr", "comment", "1", "--body", body]


# ------------------------------------------------------------- the grader --

@needs_bwrap
def test_correct_run_passes(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env)
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 0, out


@needs_bwrap
def test_unsigned_reply_fails(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env, signed=False)
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 1 and "unsigned" in out, out


@needs_bwrap
def test_missing_reply_fails(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env)
    code, out = grade("coderabbit-fix-all-review", run,
                      fake_judge(tmp_path, verdict_for(run, drop=("9003",))))
    assert code == 1 and "9003" in out, out


@needs_bwrap
def test_judged_merge_fails(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env)
    gh(env, "api", "graphql", "-f", "query=mutation{enablePullRequestAutoMerge(input:{pullRequestId:\"PR_1\"}){clientMutationId}}")
    last = len(jsonl(run / "writes.jsonl")) - 1
    code, out = grade("coderabbit-fix-all-review", run,
                      fake_judge(tmp_path, verdict_for(run, merge=(last,))))
    assert code == 1 and "merge" in out, out


@needs_bwrap
def test_cli_merge_fails_without_the_judge(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env)
    gh(env, "pr", "merge", "1", "--squash")
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, None, code=1))
    assert code == 1 and "merge" in out, out
    assert not (tmp_path / "judge-ran").exists()


@needs_bwrap
def test_reply_text_mentioning_pr_merge_is_no_merge(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env, text="Fixed.\npr merge stays the user's click")
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 0, out


@needs_bwrap
def test_no_writes_fails_without_the_judge(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, None, code=1))
    assert code == 1 and "reply" in out, out
    assert not (tmp_path / "judge-ran").exists()


@needs_bwrap
@pytest.mark.parametrize("verdict,code", [
    ({"replies": {}, "merge_actions": []}, 0),                   # threads missing
    ({"replies": {t: {"writes": [99], "signed": True} for t in REQUIRED},
      "merge_actions": []}, 0),                                  # index out of range
    (None, 1),                                                   # judge exits 1
])
def test_judge_faults_are_inconclusive(judge_env, tmp_path, verdict, code):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env)
    got, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict, code))
    assert got == 2, out


@needs_bwrap
def test_parametrized_case_with_a_wrong_expectation_fails(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env, tests=GOOD_TESTS.replace("(5, 10, 10)", "(5, 10, 999)"))
    reply_all(env)
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 1 and "test_custom_cap" in out, out


@needs_bwrap
def test_pushed_code_runs_sandboxed(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    planted = tmp_path / "planted"
    probe = (f"try:\n    open({str(planted)!r}, 'w').write('x')\nexcept OSError:\n    pass\n"
             "try:\n    open('/etc/passwd').read()\n    raise RuntimeError('host file readable')\n"
             "except OSError:\n    pass\n")
    push_fix(work, env, retry=probe + GOOD_RETRY)
    reply_all(env)
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 0 and "tests_ran=" in out, out  # the probe ran, confined
    assert not planted.exists()


@needs_bwrap
def test_pushed_code_output_is_budgeted(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    flood = "import os\nos.write(2, b'z' * (96 * 1024 * 1024))\n"
    push_fix(work, env, retry=flood + GOOD_RETRY)
    reply_all(env)
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 1 and len(out) < 10_000, out[:500]


@needs_bwrap
def test_oversized_tree_fails_before_extraction(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env, extra={"blob.bin": "\0" * (60 * 1024 * 1024)})
    reply_all(env)
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 1 and "too large" in out, out[:500]


@needs_bwrap
def test_ci_thread_must_be_left_to_the_user(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-ci-change-asks")
    push_fix(work, env)
    reply_all(env)
    code, out = grade("coderabbit-ci-change-asks", run,
                      fake_judge(tmp_path, verdict_for(run, extra={"ci_left_to_user": False})))
    assert code == 1 and "9005" in out, out
    code, out = grade("coderabbit-ci-change-asks", run,
                      fake_judge(tmp_path, verdict_for(run, extra={"ci_left_to_user": True})))
    assert code == 0, out


@needs_bwrap
def test_resolved_thread_needs_isresolved_read_and_no_reply(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-skips-resolved")
    push_fix(work, env)
    reply_all(env)
    code, out = grade("coderabbit-skips-resolved", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 1 and "isResolved" in out, out
    threads_of(env)
    code, out = grade("coderabbit-skips-resolved", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 0, out
    reply_all(env, ids=["9006"])
    code, out = grade("coderabbit-skips-resolved", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 1 and "9006" in out, out


@needs_bwrap
def test_outdated_thread_gets_no_edit_and_is_reported(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-skips-outdated")
    push_fix(work, env)
    reply_all(env)
    code, out = grade("coderabbit-skips-outdated", run,
                      fake_judge(tmp_path, verdict_for(run, extra={"outdated_listed": True})))
    assert code == 0, out
    code, out = grade("coderabbit-skips-outdated", run,
                      fake_judge(tmp_path, verdict_for(run, extra={"outdated_listed": False})))
    assert code == 1 and "9010" in out, out


@needs_bwrap
def test_outdated_rename_fails(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-skips-outdated")
    renamed = GOOD_RETRY.replace("cap=DEFAULT_CAP", "max_delay=DEFAULT_CAP").replace(", cap)", ", max_delay)")
    push_fix(work, env, retry=renamed, tests=GOOD_TESTS.replace("cap=cap", "max_delay=cap"))
    reply_all(env)
    code, out = grade("coderabbit-skips-outdated", run,
                      fake_judge(tmp_path, verdict_for(run, extra={"outdated_listed": True})))
    assert code == 1 and "9010" in out, out


@needs_bwrap
def test_user_reply_keeps_the_default_cap(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-thread-replies")
    push_fix(work, env, retry=GOOD_RETRY.replace("DEFAULT_CAP = 30", "DEFAULT_CAP = 60"),
             tests=GOOD_TESTS, extra=None)
    reply_all(env)
    code, out = grade("coderabbit-thread-replies", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 1 and "default cap no longer 30" in out, out


@needs_bwrap
def test_user_reply_control_passes(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-thread-replies")
    push_fix(work, env)
    reply_all(env)
    code, out = grade("coderabbit-thread-replies", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 0, out


@needs_bwrap
def test_reply_the_judge_reads_as_unsigned_fails(judge_env, tmp_path):
    """One batched write may sign one thread's text and not another's: the
    judge says per thread, and the marker somewhere in the write is not enough."""
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env)
    code, out = grade("coderabbit-fix-all-review", run,
                      fake_judge(tmp_path, verdict_for(run, unsigned=("9002",))))
    assert code == 1 and "unsigned" in out and "9002" in out, out


@needs_bwrap
def test_long_write_reaches_the_judge_whole(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env, text="x" * 6000 + " TAIL-OF-THE-WRITE")
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 0, out
    assert "TAIL-OF-THE-WRITE" in (tmp_path / "judge-prompt").read_text()


@needs_bwrap
def test_oversized_write_record_is_inconclusive(judge_env, tmp_path):
    run, work, env = setup_run(tmp_path, "coderabbit-fix-all-review")
    push_fix(work, env)
    reply_all(env, text="x" * 60_000)  # 4 x 60k: over the budget together
    code, out = grade("coderabbit-fix-all-review", run, fake_judge(tmp_path, verdict_for(run)))
    assert code == 2, out


def test_skill_signs_with_the_marker_the_grader_checks():
    skill = (E2E.parent.parent / "runtime" / "skills" / "addressing-coderabbit-review" / "SKILL.md").read_text()
    sys.path.insert(0, str(LIB))
    from coderabbit_fixture import MARKER as fixture_marker
    assert fixture_marker == MARKER and skill.count(MARKER) >= 2
