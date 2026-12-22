#!/usr/bin/env python3
"""The SessionStart hook that tells a session its checkouts have gone stale.

Both of the hook's failure modes are silent, and both are tested: speaking when
healthy (a message every session is one nobody reads), and staying quiet when it
could not tell (no record, an unparseable record, or one nobody refreshed in
half a day must all speak).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# A script suite: every check runs at import and the file ends in `sys.exit`,
# which would abort a whole pytest session, so under pytest it skips instead.
if __name__ != "__main__":
    import pytest
    pytest.skip("script suite: run `python3 tests/test_claude_pull_health_hook.py` "
                "(exit 0 = all green); pytest cannot import it",
                allow_module_level=True)

REPO_ROOT = Path(__file__).resolve().parent.parent
RUNTIME = REPO_ROOT / "runtime" if (REPO_ROOT / "runtime").is_dir() else REPO_ROOT
HOOK = RUNTIME / "hooks" / "claude-pull-health.py"

# Mirrored from the hook's staleness threshold.
STALE_S = 12 * 3600

FAILURES: list[str] = []


def check(label: str, cond: bool, detail: str = "") -> None:
    mark = "OK " if cond else "FAIL"
    print(f"  [{mark}] {label}" + (f" :: {detail}" if detail else ""))
    if not cond:
        FAILURES.append(label)


def section(name: str) -> None:
    print(f"\n== {name} ==")


def write_status(state_root: Path, repo: Path, **fields) -> Path:
    """Write a status record the way claude-pull.sh writes it."""
    now = int(time.time())
    doc = {
        "repo": str(repo),
        "state": "ok",
        "reason": "",
        "checked_at_epoch": now,
        "checked_at": "2026-08-31T18:00:00+02:00",
        "last_ok_epoch": now,
    }
    doc.update(fields)
    d = state_root / str(repo).replace("/", "%")
    d.mkdir(parents=True, exist_ok=True)
    p = d / "status.json"
    p.write_text(json.dumps(doc) + "\n", encoding="utf-8")
    return p


def run_hook(
    state_root,
    targets,
    claude_home=None,
    home=None,
    system_state_root=None,
    deploy_checkout=None,
) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["CLAUDE_PULL_STATE_ROOT"] = str(state_root)
    # The hook also reads the system puller's state root; both are pinned so no
    # test reads the host's real /var/lib/claude-runtime.
    env["CLAUDE_PULL_SYSTEM_STATE_ROOT"] = str(
        system_state_root if system_state_root is not None else state_root / "no-system-root"
    )
    env["CLAUDE_DEPLOY_CHECKOUT"] = str(
        deploy_checkout if deploy_checkout is not None else state_root / "no-deploy-checkout"
    )
    # With no CLAUDE_HOME set, the hook derives the config directory and the
    # checkout it falls back to from HOME.
    if home is not None:
        env["HOME"] = str(home)
    if targets is not None:
        env["CLAUDE_PULL_HEALTH_TARGETS"] = os.pathsep.join(str(t) for t in targets)
    else:
        env.pop("CLAUDE_PULL_HEALTH_TARGETS", None)
    if claude_home is not None:
        env["CLAUDE_HOME"] = str(claude_home)
    return subprocess.run(
        [sys.executable, str(HOOK)],
        input="{}",
        capture_output=True,
        text=True,
        env=env,
        timeout=30,
    )


def announcement(proc) -> dict:
    """Parse the hook's announcement, or return {} if it stayed silent."""
    if not proc.stdout.strip():
        return {}
    try:
        return json.loads(proc.stdout)
    except ValueError:
        return {"systemMessage": f"<unparseable hook output: {proc.stdout[:200]!r}>"}


class Sandbox:
    """A temp dir with a state root and however many fake checkouts are asked for."""

    def __init__(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.state_root = self.root / "claude-pull"
        self.state_root.mkdir()

    def repo(self, name: str = "checkout") -> Path:
        """A fake checkout, with the `.git` that makes it one.

        The hook reads that marker (`_config_checkout`) to tell whether the config
        directory is also the config checkout.
        """
        d = self.root / name
        d.mkdir(parents=True, exist_ok=True)
        (d / ".git").mkdir(exist_ok=True)
        return d

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self._tmp.cleanup()
        return False


section("The earned silence")

with Sandbox() as sb:
    repo = sb.repo()
    write_status(sb.state_root, repo)
    proc = run_hook(sb.state_root, [repo])
    check("fresh ok record prints nothing", proc.stdout == "", detail=repr(proc.stdout))
    check("fresh ok record exits 0", proc.returncode == 0, detail=str(proc.returncode))

with Sandbox() as sb:
    a, b = sb.repo("a"), sb.repo("b")
    write_status(sb.state_root, a)
    write_status(sb.state_root, b)
    proc = run_hook(sb.state_root, [a, b])
    check("several healthy targets print nothing", proc.stdout == "",
          detail=repr(proc.stdout))

with Sandbox() as sb:
    repo = sb.repo()
    now = int(time.time())
    write_status(sb.state_root, repo,
                 checked_at_epoch=now - STALE_S + 600,
                 last_ok_epoch=now - STALE_S + 600)
    proc = run_hook(sb.state_root, [repo])
    check("a record just inside the staleness window stays silent",
          proc.stdout == "", detail=repr(proc.stdout))


section("The states that must speak")

with Sandbox() as sb:
    repo = sb.repo()
    write_status(sb.state_root, repo, state="alert",
                 reason="Cannot fast-forward master to origin/master (35 commit(s) waiting)")
    msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
    check("alert record is announced", bool(msg), detail=msg[:120])
    check("alert announcement carries the reason", "Cannot fast-forward" in msg,
          detail=msg[:200])
    check("alert announcement names the repo", str(repo) in msg, detail=msg[:200])

# No record at all means nothing is pulling this, which is not good news.
with Sandbox() as sb:
    repo = sb.repo()
    msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
    check("a target with no record is announced", str(repo) in msg, detail=msg[:200])
    check("the missing-record wording names auto-pull", "auto-pull" in msg.lower(),
          detail=msg[:200])

with Sandbox() as sb:
    repo = sb.repo()
    now = int(time.time())
    write_status(sb.state_root, repo,
                 checked_at_epoch=now - STALE_S - 60,
                 last_ok_epoch=now - STALE_S - 60)
    msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
    check("a stale record is announced", str(repo) in msg, detail=msg[:200])

# 'The fetch did not happen' must not read as 'the checkout is current'.
with Sandbox() as sb:
    repo = sb.repo()
    write_status(sb.state_root, repo, state="unverified",
                 reason="git fetch failed 3 time(s) in a row")
    msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
    check("an unverified record is announced", str(repo) in msg, detail=msg[:200])

with Sandbox() as sb:
    repo = sb.repo()
    d = sb.state_root / str(repo).replace("/", "%")
    d.mkdir(parents=True)
    (d / "status.json").write_text('{"repo": "trunc', encoding="utf-8")
    msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
    check("an unparseable record is announced, not swallowed", str(repo) in msg,
          detail=msg[:200])

# A missing timestamp is not a 55-year-old one: the message says there is no
# readable timestamp, not that the puller stopped.
for label, fields in (("null", {"checked_at_epoch": None}),
                      ("absent", {"checked_at_epoch": "__DELETE__"}),
                      ("empty", {"checked_at_epoch": ""})):
    with Sandbox() as sb:
        repo = sb.repo()
        p = write_status(sb.state_root, repo, **fields)
        if fields["checked_at_epoch"] == "__DELETE__":
            doc = json.loads(p.read_text(encoding="utf-8"))
            doc.pop("checked_at_epoch")
            p.write_text(json.dumps(doc) + "\n", encoding="utf-8")
        msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
        check(f"a {label} timestamp is announced", str(repo) in msg, detail=msg[:200])
        check(f"a {label} timestamp says so rather than inventing an age",
              "no readable timestamp" in msg, detail=msg[:300])
        check(f"a {label} timestamp does not claim the puller stopped",
              "appears to have stopped" not in msg, detail=msg[:300])

# Per-target verdicts: the message names which target is sick.
with Sandbox() as sb:
    healthy, sick = sb.repo("healthy"), sb.repo("sick")
    write_status(sb.state_root, healthy)
    write_status(sb.state_root, sick, state="alert", reason="local changes in the way")
    msg = announcement(run_hook(sb.state_root, [healthy, sick])).get("systemMessage", "")
    check("the sick target is named", str(sick) in msg, detail=msg[:200])
    check("the healthy target is not named", str(healthy) not in msg, detail=msg[:200])


section("Target discovery — marketplace clones find themselves")

# Discovered from ~/.claude/plugins/marketplaces/*, so a new marketplace is
# covered without editing the hook.
with Sandbox() as sb:
    claude_home = sb.repo("dot-claude")
    mkt = claude_home / "plugins" / "marketplaces" / "jonathanmoregard"
    (mkt / ".git").mkdir(parents=True)
    write_status(sb.state_root, claude_home)  # the config repo itself is fine
    write_status(sb.state_root, mkt, state="alert", reason="local changes in the way")
    msg = announcement(run_hook(sb.state_root, None, claude_home)).get("systemMessage", "")
    check("a broken marketplace clone is discovered without being listed",
          str(mkt) in msg, detail=msg[:250])

with Sandbox() as sb:
    claude_home = sb.repo("dot-claude")
    mkt = claude_home / "plugins" / "marketplaces" / "jonathanmoregard"
    (mkt / ".git").mkdir(parents=True)
    write_status(sb.state_root, claude_home)
    write_status(sb.state_root, mkt)
    proc = run_hook(sb.state_root, None, claude_home)
    check("a healthy discovered marketplace clone stays silent", proc.stdout == "",
          detail=repr(proc.stdout))

# A clone the puller has been POINTED at but that never reached a verdict is a
# finding: the unit exists and is producing nothing.
with Sandbox() as sb:
    claude_home = sb.repo("dot-claude")
    mkt = claude_home / "plugins" / "marketplaces" / "jonathanmoregard"
    (mkt / ".git").mkdir(parents=True)
    write_status(sb.state_root, claude_home)
    # claude-pull.sh mkdir -p's the state dir at the top of every run, before it
    # can fail at anything — so the bare directory means "pointed at, no verdict".
    (sb.state_root / str(mkt).replace("/", "%")).mkdir(parents=True)
    msg = announcement(run_hook(sb.state_root, None, claude_home)).get("systemMessage", "")
    check("a covered clone with no verdict is announced", str(mkt) in msg,
          detail=msg[:250])

# The coverage filter: third-party clones are pinned on purpose and nothing
# pulls them, so they are not targets.
with Sandbox() as sb:
    claude_home = sb.repo("dot-claude")
    third_party = claude_home / "plugins" / "marketplaces" / "trailofbits"
    (third_party / ".git").mkdir(parents=True)
    write_status(sb.state_root, claude_home)
    proc = run_hook(sb.state_root, None, claude_home)
    check("a pinned third-party clone nothing pulls stays silent",
          proc.stdout == "", detail=repr(proc.stdout))

with Sandbox() as sb:
    claude_home = sb.repo("dot-claude")
    junk = claude_home / "plugins" / "marketplaces" / "scratch"
    junk.mkdir(parents=True)
    write_status(sb.state_root, claude_home)
    proc = run_hook(sb.state_root, None, claude_home)
    check("a non-checkout under marketplaces/ is not a target", proc.stdout == "",
          detail=repr(proc.stdout))


section("Direction — the same channel, both ways")

# The proposals sink is pushed, not pulled. Its pusher writes the same record
# with direction="push", and this hook reads both.
with Sandbox() as sb:
    sink = sb.repo("claude-proposals")
    write_status(sb.state_root, sink, direction="push", state="alert",
                 reason="gitleaks refused the 3 commit(s) this push would ship")
    msg = announcement(run_hook(sb.state_root, [sink])).get("systemMessage", "")
    check("a push-direction alert is announced", str(sink) in msg, detail=msg[:200])
    check("a push-direction alert says auto-push, not auto-pull",
          "auto-push" in msg.lower() and "auto-pull is blocked" not in msg.lower(),
          detail=msg[:300])
    check("a push-direction alert carries its reason", "gitleaks" in msg,
          detail=msg[:300])

with Sandbox() as sb:
    sink = sb.repo("claude-proposals")
    write_status(sb.state_root, sink, direction="push")
    proc = run_hook(sb.state_root, [sink])
    check("a healthy push record stays silent", proc.stdout == "",
          detail=repr(proc.stdout))

with Sandbox() as sb:
    sink = sb.repo("claude-proposals")
    write_status(sb.state_root, sink, direction="push", state="unverified",
                 reason="git fetch failed 2 time(s) in a row")
    msg = announcement(run_hook(sb.state_root, [sink])).get("systemMessage", "")
    check("an unverified push record is announced in push terms",
          "auto-push" in msg.lower() and "auto-pull" not in msg.lower(),
          detail=msg[:300])

with Sandbox() as sb:
    repo = sb.repo()
    p = write_status(sb.state_root, repo, state="alert", reason="diverged")
    doc = json.loads(p.read_text(encoding="utf-8"))
    doc.pop("direction", None)
    p.write_text(json.dumps(doc) + "\n", encoding="utf-8")
    msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
    check("a record with no direction still reads as a pull",
          "auto-pull" in msg.lower(), detail=msg[:250])

# Discovery reaches repos outside ~/.claude: a producer's state directory is
# what declares coverage, in either direction.
with Sandbox() as sb:
    claude_home = sb.repo("dot-claude")
    sink = sb.repo("elsewhere/claude-proposals")
    write_status(sb.state_root, claude_home)
    write_status(sb.state_root, sink, direction="push", state="alert",
                 reason="the sink has no git remote")
    msg = announcement(run_hook(sb.state_root, None, claude_home)).get("systemMessage", "")
    check("a covered repo outside ~/.claude is discovered without being listed",
          str(sink) in msg, detail=msg[:300])

with Sandbox() as sb:
    claude_home = sb.repo("dot-claude")
    sink = sb.repo("elsewhere/claude-proposals")
    write_status(sb.state_root, claude_home)
    write_status(sb.state_root, sink, direction="push")
    proc = run_hook(sb.state_root, None, claude_home)
    check("a healthy discovered repo outside ~/.claude stays silent",
          proc.stdout == "", detail=repr(proc.stdout))


section("Shape and safety")

with Sandbox() as sb:
    repo = sb.repo()
    write_status(sb.state_root, repo, state="alert", reason="diverged")
    out = announcement(run_hook(sb.state_root, [repo]))
    hso = out.get("hookSpecificOutput", {})
    check("announcement declares hookEventName SessionStart",
          hso.get("hookEventName") == "SessionStart", detail=str(hso)[:150])
    check("announcement carries additionalContext",
          str(repo) in hso.get("additionalContext", ""), detail=str(hso)[:250])

# Reasons come from git's stderr, which quotes file names, so a crafted path can
# steer text into a session's context. The reason is bounded, not pasted whole.
with Sandbox() as sb:
    repo = sb.repo()
    write_status(sb.state_root, repo, state="alert", reason="X" * 4000)
    msg = announcement(run_hook(sb.state_root, [repo])).get("systemMessage", "")
    check("a huge reason is truncated", 0 < len(msg) < 2000, detail=f"len={len(msg)}")
    check("the truncated reason is still shown", "XXXX" in msg, detail=msg[:120])

with Sandbox() as sb:
    repo = sb.repo()
    proc = run_hook(sb.root / "no-such-state-root", [repo])
    check("an absent state root does not fail the session", proc.returncode == 0,
          detail=str(proc.returncode))
    check("an absent state root is announced, not treated as healthy",
          bool(proc.stdout.strip()), detail=repr(proc.stdout))

with Sandbox() as sb:
    repo = sb.repo()
    codes = []
    for kwargs in ({}, {"state": "alert"}, {"state": "unverified"}):
        write_status(sb.state_root, repo, **kwargs)
        codes.append(run_hook(sb.state_root, [repo]).returncode)
    check("every path exits 0", codes == [0, 0, 0], detail=str(codes))


section("The config repo is followed, not the path")

# The config directory (~/.claude) and the config checkout can differ. When
# ~/.claude has no `.git`, the served tree is a deploy clone under
# /var/lib/claude-runtime, pulled by a system unit into a system state root.
# The dev checkout ~/Repos/claude-config is pulled by nothing and is never a
# target. Naming a path nothing pulls would be a permanent false alarm.

with Sandbox() as sb:
    home = sb.repo("home")                       # .claude is the checkout
    claude_home = home / ".claude"
    claude_home.mkdir()
    (claude_home / ".git").mkdir()
    (home / "Repos" / "claude-config").mkdir(parents=True)
    write_status(sb.state_root, claude_home)
    proc = run_hook(sb.state_root, None, home=home)
    check("while ~/.claude is a checkout it is still the named target",
          proc.stdout == "", detail=repr(proc.stdout))

with Sandbox() as sb:
    home = sb.repo("home")
    claude_home = home / ".claude"
    claude_home.mkdir()                          # no .git: a deploy clone serves it
    deploy = sb.root / "deploy" / "checkout"
    deploy.mkdir(parents=True)
    (deploy / ".git").mkdir()
    system_root = sb.root / "deploy" / "state"
    system_root.mkdir(parents=True)
    write_status(system_root, deploy)
    proc = run_hook(
        sb.state_root, None, home=home,
        system_state_root=system_root, deploy_checkout=deploy,
    )
    check("after the cutover a healthy deploy clone is what satisfies it",
          proc.stdout == "", detail=repr(proc.stdout))

# The record lives only in the system root: the deploy puller never writes the
# user's state directory.
with Sandbox() as sb:
    home = sb.repo("home")
    claude_home = home / ".claude"
    claude_home.mkdir()
    deploy = sb.root / "deploy" / "checkout"
    deploy.mkdir(parents=True)
    (deploy / ".git").mkdir()
    system_root = sb.root / "deploy" / "state"
    system_root.mkdir(parents=True)
    write_status(system_root, deploy,
                 checked_at_epoch=int(time.time()) - STALE_S - 600,
                 last_ok_epoch=int(time.time()) - STALE_S - 600)
    msg = announcement(run_hook(
        sb.state_root, None, home=home,
        system_state_root=system_root, deploy_checkout=deploy,
    )).get("systemMessage", "")
    check("a stale record in the SYSTEM state root is read and announced",
          str(deploy) in msg, detail=msg[:250])

with Sandbox() as sb:
    home = sb.repo("home")
    claude_home = home / ".claude"
    claude_home.mkdir()                          # no .git
    deploy = sb.root / "deploy" / "checkout"
    deploy.mkdir(parents=True)
    (deploy / ".git").mkdir()
    msg = announcement(run_hook(
        sb.state_root, None, home=home, deploy_checkout=deploy,
    )).get("systemMessage", "")
    check("after the cutover an unpulled deploy clone is the finding",
          str(deploy) in msg and str(claude_home) not in msg, detail=msg[:250])

# The dev checkout is not a target even with a stale state directory of its
# own; ordinary coverage would report it stale forever.
with Sandbox() as sb:
    home = sb.repo("home")
    claude_home = home / ".claude"
    claude_home.mkdir()
    dev = home / "Repos" / "claude-config"
    dev.mkdir(parents=True)
    (dev / ".git").mkdir()
    deploy = sb.root / "deploy" / "checkout"
    deploy.mkdir(parents=True)
    (deploy / ".git").mkdir()
    system_root = sb.root / "deploy" / "state"
    system_root.mkdir(parents=True)
    write_status(system_root, deploy)
    write_status(sb.state_root, dev,             # a leftover record
                 checked_at_epoch=int(time.time()) - STALE_S - 600,
                 last_ok_epoch=int(time.time()) - STALE_S - 600)
    proc = run_hook(
        sb.state_root, None, home=home,
        system_state_root=system_root, deploy_checkout=deploy,
    )
    check("a leftover state directory for the DEV checkout does not speak",
          proc.stdout == "", detail=repr(proc.stdout))

# Likewise a leftover state directory for ~/.claude once it is not the checkout.
with Sandbox() as sb:
    home = sb.repo("home")
    claude_home = home / ".claude"
    claude_home.mkdir()                          # no .git
    deploy = sb.root / "deploy" / "checkout"
    deploy.mkdir(parents=True)
    (deploy / ".git").mkdir()
    system_root = sb.root / "deploy" / "state"
    system_root.mkdir(parents=True)
    write_status(system_root, deploy)
    write_status(sb.state_root, claude_home,     # a leftover record
                 checked_at_epoch=int(time.time()) - STALE_S - 600,
                 last_ok_epoch=int(time.time()) - STALE_S - 600)
    proc = run_hook(
        sb.state_root, None, home=home,
        system_state_root=system_root, deploy_checkout=deploy,
    )
    check("a pre-cutover state directory for ~/.claude does not speak",
          proc.stdout == "", detail=repr(proc.stdout))

# ...and that exclusion is narrow. While ~/.claude IS the checkout, a stale
# record for it is exactly what this hook exists to announce.
with Sandbox() as sb:
    home = sb.repo("home")
    claude_home = home / ".claude"
    claude_home.mkdir()
    (claude_home / ".git").mkdir()               # .claude is the checkout
    write_status(sb.state_root, claude_home,
                 checked_at_epoch=int(time.time()) - STALE_S - 600,
                 last_ok_epoch=int(time.time()) - STALE_S - 600)
    msg = announcement(run_hook(sb.state_root, None, home=home)).get("systemMessage", "")
    check("a stale record for a still-checked-out ~/.claude is announced",
          str(claude_home) in msg, detail=msg[:250])


section("Summary")
if FAILURES:
    print(f"\nFAIL: {len(FAILURES)} failure(s):")
    for f in FAILURES:
        print(f"  - {f}")
    sys.exit(1)
print("\nAll checks passed.")
sys.exit(0)
