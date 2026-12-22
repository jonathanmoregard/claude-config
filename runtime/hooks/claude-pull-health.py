#!/usr/bin/env python3
"""SessionStart check: tell the session when its checkouts stopped updating.

scripts/claude-pull.sh and scripts/claude-proposals-push.sh write status
records under the state roots (_state_roots). A desktop toast does not reach
the agent, and a stale checkout looks current from inside a session, so this
states the fact in the session's own context.

Healthy prints nothing. "Could not tell" (no record, an unparseable record, a
record older than STALE_S) is announced, so that silence means checked and
healthy. Every path exits 0: a broken health check must not break startup.
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

# claude-pull.timer is Persistent=true on a laptop that suspends, so a healthy
# record is refreshed soon after resume. A threshold under a night's sleep
# would fire on the first session after every wake.
STALE_S = 12 * 3600

# Reasons are assembled from git's stderr, which quotes file names — so a repo
# can steer text of its choosing into a session's context through a crafted
# path. It is reported as bounded, quoted data.
REASON_CAP = 240

# States written by scripts/claude-pull.sh. The record on disk is the
# contract, since the producer is bash.
OK = "ok"
ALERT = "alert"
UNVERIFIED = "unverified"

# From nixos-config's claude-runtime-deploy module: `<root>/checkout` is the
# tree ~/.claude is served from and `<root>/state` is where its puller publishes.
SYSTEM_RUNTIME_ROOT = "/var/lib/claude-runtime"

# Which way the repo is meant to move. A record without the field is a pull.
PULL = "pull"
PUSH = "push"

# Journal to send the reader to, per direction. Both pullers (claude-pull,
# claude-marketplace-pull) share one script and one unit prefix.
JOURNAL = {
    PULL: "journalctl --user -u claude-pull (or, for the config repo, journalctl -u claude-runtime-deploy)",
    PUSH: "journalctl --user -u claude-proposals-push",
}


def _state_roots() -> list[Path]:
    """Every place a puller publishes its health records, nearest first.

    The config repo's deploy clone is pulled by claude-runtime-deploy.service as a
    system user and publishes to a system path, so reading only the user root
    would report the config repo as unpulled.
    """
    override = os.environ.get("CLAUDE_PULL_STATE_ROOT")
    if override:
        user_root = Path(override).expanduser()
    else:
        xdg = os.environ.get("XDG_STATE_HOME")
        base = Path(xdg).expanduser() if xdg else Path.home() / ".local" / "state"
        user_root = base / "claude-pull"
    return [user_root, _system_state_root()]


def _system_state_root() -> Path:
    """Where the deploy puller publishes. Overridable for tests only."""
    override = os.environ.get("CLAUDE_PULL_SYSTEM_STATE_ROOT")
    if override:
        return Path(override).expanduser()
    return Path(SYSTEM_RUNTIME_ROOT) / "state"


def _deploy_checkout() -> Path:
    """The clone the projection is served from, i.e. the one that is pulled.
    Overridable for tests."""
    override = os.environ.get("CLAUDE_DEPLOY_CHECKOUT")
    if override:
        return Path(override).expanduser()
    return Path(SYSTEM_RUNTIME_ROOT) / "checkout"


def _claude_home() -> Path:
    override = os.environ.get("CLAUDE_HOME")
    return Path(override).expanduser() if override else Path.home() / ".claude"


def _config_checkout() -> Path:
    """``~/.claude`` while it has a ``.git``, else the deploy clone the runtime
    projection is served from. ``~/Repos/claude-config`` is the dev checkout,
    which nothing pulls on purpose.
    """
    home = _claude_home()
    if (home / ".git").exists():
        return home
    return _deploy_checkout()


def _slug(repo: Path) -> str:
    """The directory name a puller writes for a repo: path with '/' -> '%', the
    shape `systemd-escape -p` produces."""
    return str(repo).replace("/", "%")


def _record_dir(state_roots: list[Path], repo: Path) -> Path | None:
    """The state directory for a repo, in the first root that has one."""
    for root in state_roots:
        candidate = root / _slug(repo)
        if candidate.is_dir():
            return candidate
    return None


def _covered(state_roots: list[Path], repo: Path) -> bool:
    """Has anything ever pointed a puller at this repo?

    claude-pull.sh creates the state directory at the top of every run, before
    it can fail, so its existence is the puller's own declaration of coverage.
    Either root counts.
    """
    return _record_dir(state_roots, repo) is not None


def _targets(state_roots: list[Path]) -> list[Path]:
    """Every repository whose sync this machine maintains: the config checkout,
    plus every repo with a state directory, so a new sync unit is covered without
    editing this file. Only covered repos count, so pinned third-party
    marketplace clones do not show up as unpulled. A repo that stops being synced
    keeps its state directory, so it still goes stale and speaks.
    """
    override = os.environ.get("CLAUDE_PULL_HEALTH_TARGETS")
    if override:
        return [Path(p).expanduser() for p in override.split(os.pathsep) if p]

    home = _claude_home()
    config = _config_checkout()
    # Paths that are not pulled but keep a state directory nothing refreshes:
    # ~/.claude once it is not the config checkout, and ~/Repos/claude-config. The
    # repo they stood for is already named by the path it moved to.
    retired = {home, Path.home() / "Repos" / "claude-config"}
    found = [config]
    children: list[Path] = []
    for root in state_roots:
        try:
            children.extend(sorted(root.iterdir()))
        except OSError:
            continue
    for child in children:
        if not child.is_dir():
            continue
        # A name that does not decode to an absolute path was not written by a puller.
        repo = Path(child.name.replace("%", "/"))
        if not repo.is_absolute() or repo in found:
            continue
        if repo in retired and repo != config:
            continue
        found.append(repo)
    return found


def _direction(doc) -> str:
    if isinstance(doc, dict):
        value = str(doc.get("direction") or PULL).strip().lower()
        if value in (PULL, PUSH):
            return value
    return PULL


def _record(state_roots: list[Path], repo: Path):
    """(state, reason) for one target. ``None`` state means 'no verdict'."""
    record_dir = _record_dir(state_roots, repo)
    # A repo with no state directory anywhere has no record to read; point at
    # the nearest root so the OSError branch below produces the right verdict.
    path = (record_dir or state_roots[0] / _slug(repo)) / "status.json"
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        # A state directory without a status.json means "pointed at, never reached a
        # verdict", not "nothing pulls this".
        if _covered(state_roots, repo):
            return None, (
                "the puller has been pointed at it but has never reached a "
                "verdict, so it may not have run since it was set up"
            )
        return None, "no status record exists"
    try:
        doc = json.loads(raw)
        state = str(doc["state"])
    except (ValueError, KeyError, TypeError) as exc:
        return None, f"its status record could not be read ({type(exc).__name__})"
    if not isinstance(doc, dict):
        return None, "its status record is not an object"
    return state, doc


def _age(doc: dict, key: str) -> float | None:
    """Seconds since `key`, or None when the record does not carry one.

    A missing value is its own verdict, not epoch zero.
    """
    raw = doc.get(key)
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None
    try:
        return time.time() - float(raw)
    except (TypeError, ValueError):
        return None


def _clip(text: str) -> str:
    text = " ".join(str(text).split())
    if len(text) > REASON_CAP:
        text = text[:REASON_CAP] + f"… ({len(text)} chars, truncated)"
    return text


def _verdict(state_roots: list[Path], repo: Path) -> tuple[str, str] | None:
    """(direction, one line of finding) for a target, or None when healthy.

    Each finding is worded for its direction's cost: a stalled pull serves stale
    code to the session, a stalled push leaves finished work on one disk.
    """
    state, doc = _record(state_roots, repo)

    if state is None:
        # doc is the diagnostic string in this branch, and there is no record
        # to read a direction out of.
        return PULL, (
            f"{repo}: {doc} — nothing is auto-pulling it, so how far behind "
            "origin it has drifted is unknown."
        )

    direction = _direction(doc)

    if state == ALERT:
        if direction == PUSH:
            return direction, (
                f"{repo}: auto-push is BLOCKED and its commits are not reaching "
                f"origin. Reported cause: \"{_clip(doc.get('reason', ''))}\""
            )
        return direction, (
            f"{repo}: auto-pull is BLOCKED and the checkout is not being "
            f"updated. Reported cause: \"{_clip(doc.get('reason', ''))}\""
        )

    if state == UNVERIFIED:
        if direction == PUSH:
            return direction, (
                f"{repo}: the last auto-push tick could not reach origin, so it "
                "is unknown whether its commits have been backed up. Reported "
                f"cause: \"{_clip(doc.get('reason', ''))}\""
            )
        return direction, (
            f"{repo}: the last auto-pull tick could not reach origin, so it is "
            "unknown whether this checkout is current. Reported cause: "
            f"\"{_clip(doc.get('reason', ''))}\""
        )

    age = _age(doc, "checked_at_epoch")
    if age is None:
        return direction, f"{repo}: its status record carries no readable timestamp."
    if age > STALE_S:
        tail = (
            "the pusher appears to have stopped running, so anything written "
            "since exists on this disk only."
            if direction == PUSH
            else "the puller appears to have stopped running, so this checkout "
            "may be behind origin."
        )
        return direction, (
            f"{repo}: last checked {age / 3600:.0f}h ago (threshold "
            f"{STALE_S // 3600}h) — {tail}"
        )

    if state != OK:
        return direction, (
            f"{repo}: its status record reports an unrecognised state {state!r}."
        )

    return None


def _announce(findings: list[str], any_blocked: bool, directions: set[str]) -> None:
    pulling = PULL in directions
    pushing = PUSH in directions
    if pulling and pushing:
        subject = "CLAUDE REPO SYNC"
        blocked_tail = "at least one repo this machine keeps in sync is stuck."
    elif pushing:
        subject = "CLAUDE REPO AUTO-PUSH"
        blocked_tail = "at least one repo this machine backs up is not reaching its remote."
    else:
        subject = "CLAUDE CHECKOUT AUTO-PULL"
        blocked_tail = "at least one tree this session reads from is not being updated."

    if any_blocked:
        headline = f"{subject} IS BLOCKED — {blocked_tail}"
    else:
        headline = f"{subject}: freshness UNVERIFIED."

    body = "\n".join(f"  - {f}" for f in findings)
    # Only the consequences that apply: a stale-skills warning for an unpushed
    # backup sends the reader to the wrong place.
    parts = []
    if pulling:
        parts.append(
            "skills, hooks, commands and plugins may be served from a stale "
            "tree, and a new worktree cut from origin/master may be based on an "
            "old commit"
        )
    if pushing:
        parts.append(
            "work written since the last successful push exists on this disk "
            "only, so a disk failure or a bad rm loses it"
        )
    journals = " · ".join(
        JOURNAL[d] for d in (PULL, PUSH) if d in directions
    )
    consequence = (
        f"Consequences while this holds: {'; '.join(parts)}. Journal: {journals}"
    )
    message = f"{headline}\n{body}\n{consequence}"
    json.dump(
        {
            "systemMessage": message,
            # Factual, not imperative: prompt-injection defenses may surface imperative
            # hook text to the user instead of acting on it.
            "hookSpecificOutput": {
                "hookEventName": "SessionStart",
                "additionalContext": "Repo sync health at session start:\n" + message,
            },
        },
        sys.stdout,
    )
    sys.stdout.flush()


def main() -> int:
    try:
        # Drained so the harness sees no broken pipe; the check reads machine state
        # only.
        sys.stdin.read()
    except (OSError, ValueError):
        pass

    state_roots = _state_roots()
    findings: list[str] = []
    directions: set[str] = set()
    blocked = False
    for repo in _targets(state_roots):
        verdict = _verdict(state_roots, repo)
        if verdict:
            direction, text = verdict
            findings.append(text)
            directions.add(direction)
            if "BLOCKED" in text:
                blocked = True

    if not findings:
        return 0

    _announce(findings, blocked, directions)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException:
        # A broken health check must not be the thing that breaks startup.
        sys.exit(0)
